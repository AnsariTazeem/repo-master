import { runGit } from '../git/run-git.ts';

type GitRunner = typeof runGit;

/** Time limit for the whole test-reference search; each Git call gets what remains. */
export const testSearchTimeout = 60_000;
const pathsPerSearch = 400;

export type TestReferences = { ok: true; paths: string[] } | { ok: false };

const searches = new Map<string, Promise<TestReferences>>();

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Lists the test files at `commit` that mention any of `names` as a whole word.
 * Only paths accepted by `isTest` are read. Successful results are cached for
 * the life of the process per repository, commit and name set; failures are not.
 */
export function findTestReferences(
  repositoryPath: string,
  commit: string,
  names: string[],
  isTest: (path: string) => boolean,
  git: GitRunner = runGit,
): Promise<TestReferences> {
  const key = JSON.stringify([repositoryPath, commit, [...names].sort(compare)]);
  const cached = searches.get(key);
  if (cached) return cached;
  const search = searchTests(repositoryPath, commit, names, isTest, git).then((result) => {
    if (!result.ok) searches.delete(key);
    return result;
  });
  searches.set(key, search);
  return search;
}

/** Forgets cached searches. */
export function clearTestReferenceCache() {
  searches.clear();
}

async function searchTests(
  repositoryPath: string,
  commit: string,
  names: string[],
  isTest: (path: string) => boolean,
  git: GitRunner,
): Promise<TestReferences> {
  const deadline = Date.now() + testSearchTimeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  try {
    const listing = await git(repositoryPath, ['ls-tree', '-r', '-z', commit], {
      maxBuffer: 256 * 1024 * 1024,
      timeout: remaining(),
    });
    // Only files whose contents are stored locally are searched; Git would stop at the first missing one.
    const missing = await git(repositoryPath, ['rev-list', '--objects', '--missing=print', `${commit}^{tree}`], {
      maxBuffer: 512 * 1024 * 1024,
      timeout: remaining(),
    });
    const absent = new Set(missing.toString('utf8').split('\n').filter((line) => line.startsWith('?')).map((line) => line.slice(1).trim()));
    const candidates = listing
      .toString('utf8')
      .split('\0')
      .map((entry) => {
        const tab = entry.indexOf('\t');
        const [, type, id] = entry.slice(0, Math.max(tab, 0)).split(' ');
        return tab > 0 && type === 'blob' && !absent.has(id) ? entry.slice(tab + 1) : '';
      })
      .filter((path) => path && isTest(path));
    const matched = new Set<string>();
    for (let index = 0; index < candidates.length; index += pathsPerSearch) {
      try {
        const output = await git(
          repositoryPath,
          ['grep', '-l', '-z', '-I', '-w', '-F', ...names.flatMap((name) => ['-e', name]), commit, '--', ...candidates.slice(index, index + pathsPerSearch)],
          { timeout: remaining() },
        );
        for (const entry of output.toString('utf8').split('\0')) {
          if (entry.length > commit.length + 1) matched.add(entry.slice(commit.length + 1));
        }
      } catch (error) {
        // `git grep` exits with status 1 when nothing matches.
        if ((error as { code?: unknown }).code !== 1) throw error;
      }
    }
    return { ok: true, paths: [...matched].sort(compare) };
  } catch {
    return { ok: false };
  }
}
