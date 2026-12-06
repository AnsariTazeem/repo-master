// Fetches only the commits and trees pinned in the merge catalog into local Git data.
// Blobs are skipped: the changed-path inventory compares tree entries, not file contents.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultCatalog, repositoryId } from '../src/server/merges/catalog.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');

try {
  for (const repository of defaultCatalog) {
    const path = localRepositoryPath(gitRoot, repository);
    const git = (...args: string[]) => execFileSync('git', ['-C', path, ...args], { stdio: 'inherit' });

    if (!existsSync(path)) {
      mkdirSync(path, { recursive: true });
      git('init', '--quiet', '--bare');
      git('remote', 'add', 'origin', `https://github.com/${repositoryId(repository)}.git`);
    }

    const revisions = repository.merges.flatMap((merge) => [merge.before, merge.landed]);
    git('fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', 'origin', ...revisions);
    process.stdout.write(`Fetched ${revisions.length} pinned revisions of ${repositoryId(repository)} into ${path}\n`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
