// This developer command writes only the separate pinned integration fixtures.
import { fixtureCatalog, fixtureGitRoot } from '../tests/support/repository-fixtures.ts';
import { acquireFixtures } from './fixture-acquisition.ts';

try {
  await acquireFixtures(fixtureCatalog, fixtureGitRoot);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Fixture preparation failed.');
  process.exitCode = 1;
}
