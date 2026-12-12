export interface LevelEntry {
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'submodule';
}

export const repositoryGraphLimits = { requests: 30, files: 300, parallel: 6 } as const;

/**
 * Collects file paths of a repository by reading its folders breadth first. Stops at the request and file limits,
 * so large repositories show their upper levels. The result is sorted, so the same tree gives the same list.
 */
export async function collectRepositoryFiles(
  read: (directory: string) => Promise<readonly LevelEntry[] | undefined>,
  limits: { requests: number; files: number; parallel: number } = repositoryGraphLimits,
): Promise<string[]> {
  const files = new Set<string>();
  let queue: string[] = [''];
  let requests = 0;
  while (queue.length && requests < limits.requests && files.size < limits.files) {
    const wave = queue.slice(0, Math.min(limits.parallel, limits.requests - requests));
    const rest = queue.slice(wave.length);
    requests += wave.length;
    const levels = await Promise.all(wave.map((directory) => read(directory).catch(() => undefined)));
    const next: string[] = [];
    for (const level of levels) {
      for (const entry of level ?? []) {
        if (entry.kind === 'directory') next.push(entry.path);
        else if (files.size < limits.files) files.add(entry.path);
      }
    }
    queue = [...rest, ...next];
  }
  return [...files].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
