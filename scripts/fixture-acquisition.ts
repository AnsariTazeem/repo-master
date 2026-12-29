// The default command uses only the checked-in catalog; offline donors require a fixture-specific option.
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, opendir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defaultDatabasePath, defaultGitRoot } from '../src/server/config/index.ts';
import { fixtureCommandEnvironment } from '../src/server/config/fixture-command.ts';
import { publicGitConfig, publicGitEnv, publicGitRules } from '../src/server/git/public-fetch-policy.ts';
import { isRepositoryNamePair, type RepositoryRecord } from '../src/server/repositories/index.ts';

const invalid = () => new Error('Fixture storage is not a separate, recognized fixture directory. Select a new dedicated fixture root.');
const enoent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const within = (a: string, b: string) => {
  const d = relative(a, b);
  return d === '' || (d !== '..' && !d.startsWith('..' + sep) && !isAbsolute(d));
};
const separate = (a: string, b: string) => { if (within(a, b) || within(b, a)) throw invalid(); };

// Resolve the nearest existing ancestor without creating anything. A dangling link is not a missing path.
async function physical(p: string): Promise<string> {
  try { await lstat(p); } catch (e) {
    if (!enoent(e) || dirname(p) === p) throw invalid();
    return join(await physical(dirname(p)), relative(dirname(p), p));
  }
  try { return await realpath(p); } catch { throw invalid(); }
}

// No external object store or filesystem aliases. This is an opt-in developer cache,
// not a multi-user writable boundary; keep its directories private.
async function checkBareLayout(root: string) {
  const pending = [root];
  let count = 0;
  const refused = new Set(['commondir','gitdir','config.worktree','.git','info/grafts','objects/info/alternates','objects/info/http-alternates']);
  while (pending.length) {
    const dir = pending.pop()!;
    for await (const item of await opendir(dir)) {
      const path = join(dir,item.name);
      if (++count > 32_768 || refused.has(relative(root,path).split(sep).join('/')) || item.isSymbolicLink()) throw invalid();
      if (item.isDirectory()) pending.push(path);
      else if (!item.isFile() || (await lstat(path)).nlink !== 1) throw invalid();
    }
  }
}

async function checkMirror(path: string, id: string) {
  const config = join(path,'config');
  const stat = await lstat(config);
  if (!stat.isFile() || stat.size > 1024) throw invalid();
  const cfg = await readFile(config,'utf8');
  const origin = 'https://github.com/' + id + '.git';
  const simple = publicGitConfig(origin,0,false).split('[remote "origin"]')[0];
  if (![simple,publicGitConfig(origin,0,false)].includes(cfg)) throw invalid();
  await checkBareLayout(path);
}

const rootMarker = '.repo-master-fixtures';
const rootSignature = 'repo-master-fixtures/v1\n';
async function validMarker(path: string, expected: string) {
  const stat = await lstat(path).catch(() => { throw invalid(); });
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(expected) || (await readFile(path,'utf8')) !== expected) throw invalid();
}

async function inspectRoot(root: string) {
  let stat;
  try { stat = await lstat(root); } catch (e) { if (enoent(e)) return; throw invalid(); }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022)) throw invalid();
  // Read at most one entry of an unmarked directory, never traverse an unknown root.
  const dir = await opendir(root);
  try { if (!await dir.read()) return; } finally { await dir.close(); }
  await validMarker(join(root,rootMarker),rootSignature);
}

export async function fixturePlan(catalog: readonly RepositoryRecord[], root: string, env: NodeJS.ProcessEnv, cwd = process.cwd()) {
  const absolute = (p: string) => resolve(cwd, p);
  const dest = await physical(absolute(root));
  const guarded = [absolute(defaultGitRoot), absolute(env.REPO_MASTER_GIT_ROOT ?? defaultGitRoot)];
  for (const db of [absolute(defaultDatabasePath), absolute(env.REPO_MASTER_DATA ?? defaultDatabasePath)]) {
    guarded.push(dirname(db), dirname(await physical(db)));
  }
  const blocked = await Promise.all(guarded.map(physical));
  for (const p of blocked) separate(dest, p);
  const mirror = env.REPO_MASTER_FIXTURE_FETCH_BASE;
  if (!mirror && env.REPO_MASTER_FETCH_BASE && env.REPO_MASTER_FETCH_BASE !== 'https://github.com/')
    throw new Error('Use REPO_MASTER_FIXTURE_FETCH_BASE for an explicit local fixture mirror.');
  if (mirror && (!isAbsolute(mirror) || mirror.startsWith('//') || /[\x00-\x1f\x7f]/.test(mirror))) throw invalid();
  const donor = mirror ? await physical(absolute(mirror)) : undefined;
  if (donor) { separate(dest, donor); for (const p of blocked) separate(donor, p); }
  if (process.platform !== 'linux') throw new Error('Pinned fixture acquisition requires Linux or WSL.');
  await inspectRoot(dest);
  const seen = new Set<string>();
  const jobs = [];
  for (const repo of catalog) {
    if (!isRepositoryNamePair(repo.owner, repo.name)) throw invalid();
    const id = repo.owner + '/' + repo.name;
    if (seen.has(id.toLowerCase())) throw invalid();
    seen.add(id.toLowerCase());
    const pins = [...new Set(repo.merges.flatMap(pair => [pair.before, pair.landed]))].sort();
    if (!pins.length || pins.length > 32 || pins.some(pin => !/^[0-9a-f]{40}$/.test(pin))) throw invalid();
    const path = join(dest, id + '.git'), source = donor ? join(donor, id + '.git') : 'https://github.com/' + id + '.git';
    if (await physical(path) !== path) throw invalid();
    if (donor && (await physical(source) !== source || !(await lstat(source)).isDirectory())) throw invalid();
    if (donor) await checkMirror(source, id);
    const proof = JSON.stringify({ version: 1, source, pins }) + '\n';
    let existing = true;
    try { await lstat(path); } catch (e) { if (!enoent(e)) throw e; existing = false; }
    if (existing) {
      // Never run a fetch into an adopted checkout; only our immutable published cache can be reused.
      for (const [name, expect] of [['repo-master-fixture.json', proof], ['config', fixtureConfig(source, !!donor)]]) {
        await validMarker(join(path,name),expect);
      }
      await checkBareLayout(path);
    }
    jobs.push({ id, pins, path, source, existing, proof, local: !!donor });
  }
  return jobs;
}

// Git config parses semicolons, quotes and backslashes in local paths; keep the literal path.
const fixtureConfig = (source: string, local: boolean) =>
  publicGitConfig(local ? JSON.stringify(source) : source, 0, false);

export const fixtureChildEnvironment = (local: boolean) => ({ ...publicGitEnv, GIT_ALLOW_PROTOCOL: local ? 'file' : 'https' });

// Real fixture pack payloads exceed the sparse production fetch ceiling. This separate
// limit covers a shallow full-tree fixture pack, not aggregate disk or network usage.
const packLimit = 256 * 1024 * 1024;
function run(path: string, local: boolean, args: string[], input = ''): Promise<void> {
  const fetch = args[0] === 'fetch';
  const command = fetch ? '/usr/bin/prlimit' : '/usr/bin/git';
  const commandArgs = [...(fetch ? ['--fsize=' + packLimit + ':' + packLimit, '--', '/usr/bin/git'] : []),
    '--literal-pathspecs', '--git-dir=' + path, ...publicGitRules.flatMap(x => ['-c', x]),
    ...(local ? ['-c', 'protocol.file.allow=always', '-c', 'protocol.https.allow=never'] : []),
    '-c', 'fetch.unpackLimit=1', '-c', 'transfer.unpackLimit=1', ...args];
  return new Promise((res, rej) => {
    // Ignore the object listing entirely: success is the exit status, not unbounded buffered output.
    const proc = spawn(command, commandArgs, {env: fixtureChildEnvironment(local), detached: true, stdio: ['pipe','ignore','ignore']});
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      try { if (proc.pid) process.kill(-proc.pid, 'SIGKILL'); } catch { /* group already exited */ }
    }, fetch ? 180_000 : 60_000);
    proc.stdin.on('error', () => {}); proc.stdin.end(input);
    proc.once('error', () => { clearTimeout(timer); rej(new Error('Required fixture Git tooling is unavailable.')); });
    proc.once('close', code => {
      clearTimeout(timer);
      if (!stopped && code === 0) res(); else rej(new Error('Pinned fixture command failed or exceeded its bounds.'));
    });
  });
}

export async function acquireFixtures(catalog: readonly RepositoryRecord[], root: string, options: {env?: NodeJS.ProcessEnv; log?: (line: string) => void} = {}) {
  const jobs = await fixturePlan(catalog, root, options.env ?? fixtureCommandEnvironment());
  const log = options.log ?? ((line: string) => process.stdout.write(line));
  // Includes every catalog entry, so a conflict in a later entry cannot partially populate the first.
  const verify = (path: string, local: boolean, pins: string[]) =>
    run(path, local, ['rev-list','--objects','--no-object-names','--missing=error','--stdin'],
      pins.map(pin => pin + '^{commit}').join('\n') + '\n');
  for (const j of jobs) if (j.existing) await verify(j.path,j.local,j.pins);
  if (jobs.some(j => !j.existing)) {
    // Create the root only after every destination, origin and pin has passed preflight.
    const dest = dirname(dirname(jobs[0].path));
    await mkdir(dest,{recursive:true,mode:0o700});
    if (await realpath(dest) !== dest) throw invalid();
    await inspectRoot(dest);
    try { await writeFile(join(dest,rootMarker),rootSignature,{mode:0o600,flag:'wx'}); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; await validMarker(join(dest,rootMarker),rootSignature); }
  }
  for (const j of jobs) {
    if (!j.existing) {
      const parent = dirname(j.path);
      await mkdir(parent, {recursive: true, mode: 0o700});
      if (await realpath(parent) !== parent) throw invalid();
      const stage = await mkdtemp(join(parent,'.fixture-'));
      let committed = false;
      try {
        await run(stage, j.local, ['init','--bare','--quiet','--template=']);
        await writeFile(join(stage,'config'), fixtureConfig(j.source, j.local), {mode: 0o600});
        await run(stage, j.local, ['fetch','--quiet','--no-tags','--no-recurse-submodules','--depth=1','--no-write-fetch-head',j.source,...j.pins]);
        await verify(stage,j.local,j.pins);
        // Anchor exactly the checked-in pins; fetch without FETCH_HEAD intentionally retains no incidental refs.
        await run(stage, j.local, ['update-ref','--stdin'],j.pins.map(pin => 'create refs/fixtures/' + pin + ' ' + pin + '\n').join(''));
        await writeFile(join(stage,'repo-master-fixture.json'), j.proof, {mode: 0o600, flag: 'wx'});
        // A concurrent published cache is nonempty, and cannot be overwritten by rename.
        try { await lstat(j.path); throw invalid(); } catch (e) { if (!enoent(e)) throw e; }
        await rename(stage,j.path); committed = true;
      } finally { if (!committed) await rm(stage, {recursive:true,force:true}); }
    }
    log('Verified ' + j.pins.length + ' pinned revisions of ' + j.id + '\n');
  }
}
