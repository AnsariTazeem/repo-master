import { execFile, execFileSync, type StdioOptions } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { publicGitEnv, publicGitRules } from './public-fetch-policy.ts';
import { inheritedEnvironment } from '../config/index.ts';

const exec = promisify(execFile);

export const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Time a Git process gets to exit after it is asked to stop, in milliseconds. */
export const killGraceMs = 2_000;

/** Default time limit for one Git command, in milliseconds. */
export const defaultGitTimeout = 15_000;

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

/** Runs a Git command with replacement refs and lazy fetching disabled, plus the network policy when requested. */
export async function runGit(
  repository: string,
  args: string[],
  { maxBuffer = 8 * 1024 * 1024, timeout = defaultGitTimeout, network, publicNetwork, input, signal }: GitOptions = {},
): Promise<Buffer> {
  signal?.throwIfAborted();
  const call = invocation(repository, args, network, publicNetwork);
  const running = exec(publicNetwork ? '/usr/bin/git' : 'git', call.args, { encoding: 'buffer', env: call.env, maxBuffer, timeout });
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
    return stdout;
  } catch (error) {
    // The promise settles after the process has exited.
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
  const call = invocation(repository, args, network);
  execFileSync('git', call.args, { env: call.env, stdio, timeout });
}

export async function requireCommit(repository: string, revision: string): Promise<void> {
  const actual = (await runGit(repository, ['cat-file', '-t', revision])).toString('utf8');
  if (actual.trim() !== 'commit') throw new Error(`Object ${revision} is not a Git commit`);
}
