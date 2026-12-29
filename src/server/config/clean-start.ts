// A developer-only child environment. Never forward application or provider settings;
// the built server starts with its normal defaults and an empty private working store.
import { join, win32 } from 'node:path';

export function cleanStartEnvironment(directory: string, platform = process.platform): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
    TMPDIR: directory, TMP: directory, TEMP: directory,
    LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
    REPO_MASTER_DATA: join(directory, 'repo-master.db'),
    REPO_MASTER_GIT_ROOT: join(directory, 'git'),
    HOST: '127.0.0.1', PORT: '0',
  };
  if (platform === 'win32') {
    // Windows needs its operating-system directory; it is the only inherited entry.
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory is unavailable.');
    Object.assign(environment, {
      SystemRoot: systemRoot, WINDIR: systemRoot, PATH: win32.join(systemRoot, 'System32'),
      APPDATA: directory, LOCALAPPDATA: directory,
    });
  } else {
    environment.PATH = '/usr/bin:/bin';
  }
  return environment;
}
