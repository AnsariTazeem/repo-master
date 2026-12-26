// The Linux service talks to one anonymous GitHub HTTPS origin. REST visibility and
// immutable-repository admission are separate requirements; Git is never proof of access.
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const refused = () => new Error('Public Git checkout could not be verified.');
const localCheckouts = new Set<string>();

/** Explicit offline/local importer fixture capability, never derived from persisted origin config. */
export function registerLocalGitCheckout(repository: string): () => void {
  const path = resolve(repository);
  localCheckouts.add(path);
  return () => { localCheckouts.delete(path); };
}
export const isRegisteredLocalCheckout = (repository: string) => localCheckouts.has(resolve(repository));
export const isLocalGitPath = (remote: string) => isAbsolute(remote) && !remote.startsWith('//') && !/[\0\r\n]/.test(remote);

export function publicGitOrigin(repository: string) {
  const path = resolve(repository);
  const owner = basename(dirname(path));
  const filename = basename(path);
  if (!filename.endsWith('.git')) throw refused();
  const name = filename.slice(0, -4);
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name) ||
      name === '.' || name === '..' || name.endsWith('.git')) throw refused();
  return 'https://github.com/' + owner + '/' + name + '.git';
}

export function requirePublicGitOrigin(repository: string, remote: string) {
  if (process.platform !== 'linux' || remote !== publicGitOrigin(repository)) throw refused();
}

export const publicGitEnv = Object.freeze({
  PATH: '/usr/bin:/bin', HOME: '/dev/null', XDG_CONFIG_HOME: '/dev/null', LANG: 'C', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0',
  GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false', GCM_INTERACTIVE: 'Never',
  GIT_ALLOW_PROTOCOL: 'https', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
});
export const publicGitRules = [
  'protocol.allow=never', 'protocol.https.allow=always', 'protocol.file.allow=never', 'core.hooksPath=/dev/null',
  'core.askPass=/bin/false', 'credential.helper=', 'credential.interactive=false', 'http.extraHeader=',
  'http.proxy=', 'http.emptyAuth=false', 'http.followRedirects=false', 'http.sslVerify=true',
  'fetch.recurseSubmodules=false', 'fetch.writeCommitGraph=false', 'maintenance.auto=false',
];
export function publicGitConfig(remote: string, format = 0, promisor = true) {
  return '[core]\n\trepositoryformatversion = ' + format + '\n\tfilemode = true\n\tbare = true\n' +
    '[remote "origin"]\n\turl = ' + remote + '\n' + (promisor ? '\tpromisor = true\n\tpartialclonefilter = blob:none\n' : '');
}

/** Existing generated configs are compatible; never adopt custom config, includes or URL rewrites. */
export async function verifyPublicGitCheckout(repository: string, remote: string) {
  requirePublicGitOrigin(repository, remote);
  const path = resolve(repository);
  try {
    for (const part of [path, join(path, 'objects'), join(path, 'objects', 'info')]) {
      if (!(await lstat(part)).isDirectory() || await realpath(part) !== part) throw refused();
    }
    for (const name of ['commondir', 'gitdir', 'config.worktree', '.git', 'objects/info/alternates', 'objects/info/http-alternates']) {
      try { await lstat(join(path, name)); throw refused(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const file = await open(join(path, 'config'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) throw refused();
      const bytes = await file.readFile();
      if (![0, 1].some(format => [false, true].some(promisor => bytes.equals(Buffer.from(publicGitConfig(remote, format, promisor)))))) throw refused();
    } finally { await file.close(); }
  } catch { throw refused(); }
}
