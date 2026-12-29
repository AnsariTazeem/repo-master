import { execFile, execFileSync, spawn, type StdioOptions } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { publicGitEnv, publicGitRules, publicGitOrigin, verifyPublicGitCheckout, isRegisteredLocalCheckout } from './public-fetch-policy.ts';
import { assertRequiredRepositoryFence, currentRepositoryFence, repositoryFenceGitRoot } from '../access/index.ts';
import { inheritedEnvironment } from '../config/index.ts';
import { residentEvaluationGitRead } from './resident-evaluation.ts';
import { assertStorageCapacity, storageCapacityEnabled, storageGitPackFileBytes, storageGitReservationBytes, storageGitReservationInodes, storageMetadataBytes, storageMetadataInodes, withStorageReservation } from '../capacity/index.ts';

const exec = promisify(execFile);

export const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Time a Git process gets to exit after it is asked to stop, in milliseconds. */
export const killGraceMs = 2_000;

/** Default time limit for one Git command, in milliseconds. */
export const defaultGitTimeout = 15_000;

/** These errors mean the single bounded fetch was too large, not that its remote was unavailable. */
export class GitPackLimitError extends Error {
  constructor() { super('The Git fetch exceeded its bounded pack size.'); }
}

const capacityPollMs = 200;
const capacityWatchMarginBytes = 32 * 1024 * 1024;
type GitCommand = { command: string; args: string[]; env: NodeJS.ProcessEnv };

/** Scope only public fetches to the proven Linux file limit and pack-only transfer.
 * No shell, no credential/config changes, no unbounded fallback if prlimit fails. */
export function boundedPublicFetchCommand(call: GitCommand): GitCommand {
  if (call.command !== '/usr/bin/git') throw new Error('Unexpected public Git command.');
  const cap = String(storageGitPackFileBytes);
  return {
    command: '/usr/bin/prlimit',
    args: ['--fsize=' + cap + ':' + cap, '--', call.command,
      '-c', 'fetch.unpackLimit=1', '-c', 'transfer.unpackLimit=1', ...call.args],
    env: call.env,
  };
}


/** Arguments and environment applied to every Git command. */
export const readOnlyPolicy = {
  args: ['--literal-pathspecs'],
  env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '0', GIT_ALLOW_PROTOCOL: '' },
} as const;

/** Configuration and environment for commands that touch an untrusted repository or remote. */
export const networkPolicy = {
  // Only the remote's own transport is enabled, and no hook from fetched data can run.
  config: ['protocol.allow=never', 'protocol.https.allow=always', 'core.hooksPath=/dev/null'],
  localTransportConfig: ['protocol.file.allow=always'],
  env: { GIT_TERMINAL_PROMPT: '0' },
} as const;

export interface GitOptions {
  maxBuffer?: number;
  timeout?: number;
  /** Applies the network policy. A remote that is not an https URL also enables the local file transport. */
  network?: { remote?: string };
  /** An already-verified production GitHub checkout; no inherited environment or credentials. */
  publicNetwork?: boolean;
  /** Text written to the command's standard input. */
  input?: string;
  /** Stops the command when aborted: the process is terminated, then killed after a short grace period. */
  signal?: AbortSignal;
}

/** Decodes Git output as strict UTF-8 text. */
export function decode(output: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output);
}

function invocation(repository: string, args: string[], network: GitOptions['network'], publicNetwork = false) {
  if (publicNetwork) return {
    args: [...readOnlyPolicy.args, '--git-dir=' + resolve(repository), ...publicGitRules.flatMap(entry => ['-c', entry]), ...args],
    env: { ...publicGitEnv },
  };
  const config: string[] = [];
  const local = network?.remote !== undefined && !network.remote.startsWith('https://');
  if (network) {
    config.push(...networkPolicy.config);
    if (local) config.push(...networkPolicy.localTransportConfig);
  }
  return {
    args: [...readOnlyPolicy.args, '-C', repository, ...config.flatMap((entry) => ['-c', entry]), ...args],
    env: { ...inheritedEnvironment(), ...readOnlyPolicy.env, ...(network ? { ...networkPolicy.env, GIT_ALLOW_PROTOCOL: local ? 'file' : 'https' } : {}) },
  };
}

function assertScopedPath(repository: string): void {
  const scope = currentRepositoryFence();
  if (!scope) return;
  assertRequiredRepositoryFence();
  const artifact = scope.dataKey.slice('artifact:'.length);
  const [owner, name, ...extra] = scope.repository.split('/');
  const suffix = sep + ['.public-imports', artifact, owner, name + '.git'].join(sep);
  const trustedRoot = repositoryFenceGitRoot();
  const exact = trustedRoot ? resolve(trustedRoot, '.public-imports', artifact, owner, name + '.git') : undefined;
  if (extra.length || !owner || !name || (exact ? resolve(repository) !== exact : !resolve(repository).endsWith(suffix)))
    throw new Error('Git checkout does not match verified repository identity.');
}

/** Scrub environment for scoped offline reads as well as anonymous public fetches. */
export async function prepareScopedGitRead(repository: string, args: string[], { literalPathspecs = true }: { literalPathspecs?: boolean } = {}) {
  const scope = currentRepositoryFence();
  const literal = literalPathspecs ? ['--literal-pathspecs'] : [];
  assertRequiredRepositoryFence();
  const residentEnv = residentEvaluationGitRead(args, !!scope);
  if (residentEnv) {
    return { command: 'git', args: [...literal, '--git-dir=' + resolve(repository), ...args], env: residentEnv, signal: scope?.signal };
  }
  if (!scope) return { command: 'git', args: [...literal, '-C', repository, ...args], env: { ...inheritedEnvironment(), ...readOnlyPolicy.env }, signal: undefined as AbortSignal | undefined };
  assertScopedPath(repository);
  if (isRegisteredLocalCheckout(repository))
    return { command: 'git', args: [...literal, '-C', repository, ...args], env: { ...inheritedEnvironment(), ...readOnlyPolicy.env }, signal: scope.signal };
  await verifyPublicGitCheckout(repository, publicGitOrigin(repository));
  assertRequiredRepositoryFence();
  return {
    command: '/usr/bin/git',
    args: [...literal, '--git-dir=' + resolve(repository), ...publicGitRules.flatMap(entry => ['-c', entry]), ...args],
    env: { ...publicGitEnv, GIT_ALLOW_PROTOCOL: '' },
    signal: scope.signal,
  };
}

/** Scoped Linux dispatch owns one process group, including an HTTPS helper. */
function runScopedCommand(
  call: GitCommand,
  input: string | undefined, signal: AbortSignal | undefined, timeout: number, maxBuffer: number,
  watch?: { check(): void; boundedPack?: boolean },
): Promise<Buffer> {
  assertRequiredRepositoryFence();
  watch?.check();
  signal?.throwIfAborted();
  const grouped = process.platform === 'linux';
  const child = spawn(call.command, call.args, { env: call.env, stdio: ['pipe', 'pipe', 'pipe'], detached: grouped });
  let limitError: Error | undefined;
  let stopped = false;
  let closed = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const output: Buffer[] = [];
  let bytes = 0;
  let errorBytes = 0;
  let packDiagnostic = '';
  const fail = (message: string) => { limitError ??= new Error(message); stop(); };
  const kill = (how: NodeJS.Signals) => {
    try { if (grouped && child.pid) process.kill(-child.pid, how); else child.kill(how); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') limitError ??= new Error('Could not stop Git process.'); }
  };
  const stop = () => {
    if (stopped || closed) return;
    stopped = true;
    kill('SIGTERM');
    grace = setTimeout(() => kill('SIGKILL'), killGraceMs);
  };
  // Keep the reservation until the process group has actually drained.
  const capacityTimer = watch ? setInterval(() => {
    try { watch.check(); } catch (error) {
      limitError ??= error instanceof Error ? error : new Error('Git capacity could not be verified.');
      stop();
    }
  }, capacityPollMs) : undefined;
  const timer = timeout > 0 ? setTimeout(() => fail('Git command timed out.'), timeout) : undefined;
  const abort = () => stop();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const clean = () => { closed = true; clearTimeout(timer); clearTimeout(grace); clearInterval(capacityTimer); signal?.removeEventListener('abort', abort); };
  child.stdin.on('error', () => {});
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxBuffer) fail('Git output exceeded its bound.');
    else output.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    errorBytes += chunk.length;
    if (watch?.boundedPack && packDiagnostic.length < 4096) packDiagnostic += chunk.toString('utf8').slice(0, 4096 - packDiagnostic.length);
    if (errorBytes > maxBuffer) fail('Git error output exceeded its bound.');
  });
  const finished = new Promise<Buffer>((resolveOutput, reject) => {
    child.once('error', error => { clean(); reject(error); });
    child.once('close', (code, exitSignal) => {
      // A helper can close its pipes before exiting. Terminate the owned process
      // group again on a stopped command before releasing the reservation.
      if (stopped && grouped) kill('SIGKILL');
      clean();
      try {
        assertRequiredRepositoryFence();
        signal?.throwIfAborted();
        if (limitError) throw limitError;
        watch?.check();
        if (code !== 0) {
          if (watch?.boundedPack && (exitSignal === 'SIGXFSZ' || /file (?:size limit exceeded|too large)|(?:died of|terminated by) signal (?:25|SIGXFSZ)/i.test(packDiagnostic)))
            throw new GitPackLimitError();
          throw new Error('Git command failed.');
        }
        resolveOutput(Buffer.concat(output, bytes));
      } catch (error) { reject(error); }
    });
  });
  child.stdin.end(input ?? '');
  return finished;
}

/** Runs a Git command with replacement refs and lazy fetching disabled, plus the network policy when requested. */
export async function runGit(
  repository: string,
  args: string[],
  { maxBuffer = 8 * 1024 * 1024, timeout = defaultGitTimeout, network, publicNetwork, input, signal }: GitOptions = {},
): Promise<Buffer> {
  assertRequiredRepositoryFence();
  const scope = currentRepositoryFence();
  const scopeSignal = scope?.signal;
  signal = signal && scopeSignal ? AbortSignal.any([signal, scopeSignal]) : signal ?? scopeSignal;
  signal?.throwIfAborted();
  let call: GitCommand;
  const residentEnv = residentEvaluationGitRead(args, !!(network || publicNetwork || scope));
  if (residentEnv) {
    call = await prepareScopedGitRead(repository, args);
  } else if (scope && !network && !publicNetwork) {
    call = await prepareScopedGitRead(repository, args);
  } else {
    // Local fixture init runs at the parent for the explicitly registered target.
    const fixtureInit = scope && network?.remote && args[0] === 'init' && isRegisteredLocalCheckout(args.at(-1) ?? '');
    if (scope && !fixtureInit) assertScopedPath(repository);
    call = { command: publicNetwork ? '/usr/bin/git' : 'git', ...invocation(repository, args, network, publicNetwork) };
  }
  assertRequiredRepositoryFence();
  signal?.throwIfAborted();
  const fetch = !!(publicNetwork || network) && args.includes('fetch');
  const initialize = !!(publicNetwork || network) && args[0] === 'init';
  if (storageCapacityEnabled() && (fetch || initialize)) {
    const boundedPack = fetch && !!publicNetwork;
    const dispatch = boundedPack ? boundedPublicFetchCommand(call) : call;
    const bytes = fetch ? storageGitReservationBytes : storageMetadataBytes;
    const inodes = fetch ? storageGitReservationInodes : storageMetadataInodes;
    assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
    return withStorageReservation('git', bytes, inodes, async lease => {
      const check = () => {
        lease.check();
        // Stop BEFORE the reserve floor, allowing a margin between physical
        // samples. Per-file prlimit and serialized admission are independent.
        assertStorageCapacity('git', capacityWatchMarginBytes, storageMetadataInodes);
      };
      const stdout = await runScopedCommand(dispatch, input, signal, timeout, maxBuffer, { check, boundedPack });
      assertRequiredRepositoryFence();
      lease.check();
      return stdout;
    });
  }
  if (scope) {
    const stdout = await runScopedCommand(call, input, signal, timeout, maxBuffer);
    if (!network && !publicNetwork) await prepareScopedGitRead(repository, args);
    assertRequiredRepositoryFence();
    return stdout;
  }
  const running = exec(call.command, call.args, { encoding: 'buffer', env: call.env, maxBuffer, timeout });
  const { child } = running;
  child.stdin?.on('error', () => {});
  child.stdin?.end(input ?? '');
  let grace: NodeJS.Timeout | undefined;
  const stop = () => {
    child.kill('SIGTERM');
    grace = setTimeout(() => child.kill('SIGKILL'), killGraceMs);
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const { stdout } = await running;
    assertRequiredRepositoryFence();
    signal?.throwIfAborted();
    return stdout;
  } catch (error) {
    // The promise settles after the process has exited.
    assertRequiredRepositoryFence();
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
    clearTimeout(grace);
  }
}

/** Synchronous variant of `runGit` for command-line scripts. */
export function runGitSync(
  repository: string,
  args: string[],
  { timeout = defaultGitTimeout, network, stdio = 'ignore' }: Pick<GitOptions, 'timeout' | 'network'> & { stdio?: StdioOptions } = {},
): void {
  assertRequiredRepositoryFence();
  if (currentRepositoryFence()) throw new Error('Scoped synchronous Git execution is not supported.');
  const residentEnv = residentEvaluationGitRead(args, !!network);
  const call = residentEnv
    ? { args: [...readOnlyPolicy.args, '--git-dir=' + resolve(repository), ...args], env: residentEnv }
    : invocation(repository, args, network);
  execFileSync('git', call.args, { env: call.env, stdio, timeout });
}

export async function requireCommit(repository: string, revision: string): Promise<void> {
  const actual = (await runGit(repository, ['cat-file', '-t', revision])).toString('utf8');
  if (actual.trim() !== 'commit') throw new Error(`Object ${revision} is not a Git commit`);
}
