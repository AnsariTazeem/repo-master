import { spawn } from 'node:child_process';
import { inheritedEnvironment } from '../config/index.ts';
import { commitPattern, readOnlyPolicy } from './run-git.ts';

export interface PathStreamOptions {
  /** Directory to list below; the whole tree when empty. */
  directory?: string;
  /** Entries to pass over before collecting. */
  skip?: number;
  /** Most paths to collect. */
  limit: number;
  /** Longest time to read, in milliseconds. */
  timeoutMs: number;
}

export interface PathStream {
  paths: string[];
  /** Why reading stopped before the end of the tree. */
  stoppedBy?: 'files' | 'time';
}

/**
 * Reads the file paths of a commit's tree as Git produces them, without holding the whole listing in memory.
 * Reading stops, and the Git process is ended, at the file limit or the time limit.
 */
export function streamTreePaths(repository: string, revision: string, { directory = '', skip = 0, limit, timeoutMs }: PathStreamOptions): Promise<PathStream> {
  if (!commitPattern.test(revision)) return Promise.reject(new Error('Revision must be a full lowercase Git commit ID'));
  const args = ['--literal-pathspecs', '-C', repository, 'ls-tree', '-r', '--name-only', '--full-tree', '-z', revision];
  if (directory) args.push('--', `${directory}/`);
  const child = spawn('git', args, { env: { ...inheritedEnvironment(), ...readOnlyPolicy.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    const paths: string[] = [];
    let seen = 0;
    let rest = '';
    let stoppedBy: PathStream['stoppedBy'];
    let settled = false;
    let failure = '';
    const stop = (reason: 'files' | 'time') => {
      stoppedBy ??= reason;
      child.kill();
    };
    const timer = setTimeout(() => stop('time'), timeoutMs);
    const accept = (path: string) => {
      if (stoppedBy) return;
      if (seen++ < skip) return;
      if (paths.length >= limit) return stop('files');
      paths.push(path);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      const parts = (rest + chunk).split('\0');
      rest = parts.pop() ?? '';
      for (const part of parts) accept(part);
    });
    child.stderr.on('data', (chunk: Buffer) => (failure += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(timer);
      if (!settled) reject(error);
      settled = true;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (!stoppedBy && code !== 0) return reject(new Error(`Git could not list the tree: ${failure.trim() || `exit ${code}`}`));
      if (!stoppedBy && rest) accept(rest);
      resolve({ paths, ...(stoppedBy ? { stoppedBy } : {}) });
    });
  });
}
