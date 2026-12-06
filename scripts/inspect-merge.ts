import { inspectLandedChanges } from '../src/server/git/landed-changes.ts';

try {
  const [repository, before, landed, ...extra] = process.argv.slice(2);
  if (!repository || !before || !landed || extra.length) {
    throw new Error('Usage: npm run inspect:merge -- <git-repo-path> <before-commit> <landed-commit>');
  }

  const result = await inspectLandedChanges(repository, before, landed);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
