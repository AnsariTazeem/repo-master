export interface LevelEntry {
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'submodule';
}

export const repositoryGraphLimits = { requests: 30, files: 300, parallel: 6 } as const;

export interface RepositoryFileSample {
  files: string[];
  /** No whole-repository total can be inferred from an unread subtree. */
  unreadDirectories: number;
  unvisitedDirectories: number;
  omittedEntries: number;
  fileLimitReached: boolean;
}

export interface TreeLevel {
  entries: readonly LevelEntry[];
  /** Entries the server omitted from this directory listing (not necessarily files). */
  omitted: number;
}

const byPath = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** A bounded breadth-first sample. A failed root is unavailable, not an empty repository. */
export async function collectRepositorySample(
  read: (directory: string) => Promise<TreeLevel | undefined>,
  limits: { requests: number; files: number; parallel: number } = repositoryGraphLimits,
): Promise<RepositoryFileSample> {
  const files = new Set<string>();
  const visited = new Set(['']);
  let queue = [''];
  let requests = 0, unreadDirectories = 0, omittedEntries = 0;
  let fileLimitReached = false;
  if (limits.parallel < 1 || limits.files < 1 || limits.requests < 1) throw new RangeError('Map limits must be positive');
  while (queue.length && requests < limits.requests && files.size < limits.files) {
    const wave = queue.slice(0, Math.min(limits.parallel, limits.requests - requests));
    queue = queue.slice(wave.length);
    requests += wave.length;
    const levels = await Promise.all(wave.map(async (path) => {
      try {
        const level = await read(path);
        if (!level) throw new Error('Directory unavailable');
        return level;
      } catch (error) {
        if (!path || (error instanceof Error && error.name === 'AbortError')) throw error;
        return undefined;
      }
    }));
    for (const level of levels) {
      if (!level) { unreadDirectories++; continue; }
      omittedEntries += level.omitted;
      for (const entry of level.entries) {
        if (entry.kind === 'directory') {
          if (!visited.has(entry.path)) { queue.push(entry.path); visited.add(entry.path); }
        } else if (files.size < limits.files) files.add(entry.path);
        else if (!files.has(entry.path)) fileLimitReached = true;
      }
    }
  }
  return { files: [...files].sort(byPath), unreadDirectories, unvisitedDirectories: queue.length, omittedEntries, fileLimitReached };
}
