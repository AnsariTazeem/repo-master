// Developer evaluation chooses fixture-only storage and can run the lexical baseline
// without inheriting application or hosted-provider credentials.
import { resolve, win32 } from 'node:path';

export function evaluationFixtureRoot() {
  return resolve(process.env.REPO_MASTER_FIXTURE_GIT_ROOT ?? '.cache/fixtures/git');
}

export function baselineEvaluationEnvironment(directory: string): NodeJS.ProcessEnv {
  const windows = process.platform === 'win32';
  const nullFile = windows ? 'NUL' : '/dev/null';
  const child: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
    TMPDIR: directory, TEMP: directory, TMP: directory,
    LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: nullFile, GIT_CONFIG_GLOBAL: nullFile,
    GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
    REPO_MASTER_FIXTURE_GIT_ROOT: evaluationFixtureRoot(),
  };
  if (windows) {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory is unavailable.');
    Object.assign(child, { SystemRoot: systemRoot, WINDIR: systemRoot, APPDATA: directory, LOCALAPPDATA: directory });
  }
  return child;
}

/** Git must not inherit provider credentials, Git configuration overrides or
 * proxy helpers even when a developer explicitly opts into hosted ranking. */
export function residentEvaluationGitEnvironment(): NodeJS.ProcessEnv {
  const windows = process.platform === 'win32';
  const nullFile = windows ? 'NUL' : '/dev/null';
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: nullFile, XDG_CONFIG_HOME: nullFile,
    LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: nullFile, GIT_CONFIG_GLOBAL: nullFile,
    GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
  };
  if (windows) {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory is unavailable.');
    Object.assign(env, { SystemRoot: systemRoot, WINDIR: systemRoot });
  }
  return env;
}
