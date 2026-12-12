// Integration checks against the public fixtures. Populate them with `npm run fixture:fetch`.
import { fixtureCatalog, fixtureGitRoot } from './support/repository-fixtures.ts';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { repositoryId } from '../src/server/repositories/catalog.ts';
import { localRepositoryPath, type MergeInventory } from '../src/server/merges/inventory.ts';

const gitRoot = fixtureGitRoot;

const cases = [
  { repository: 'RocketChat/Rocket.Chat', merge: 43647, paths: 7 },
  { repository: 'cli/cli', merge: 15238, paths: 4 },
];

for (const { repository: id, merge: number, paths } of cases) {
  const repository = fixtureCatalog.find((candidate) => repositoryId(candidate) === id)!;
  const merge = repository.merges.find((candidate) => candidate.number === number)!;
  const path = localRepositoryPath(gitRoot, repository);

  test(
    `${id} #${number} inventory lists exactly ${paths} paths matching git diff`,
    { skip: existsSync(path) ? false : `${id} fixture missing; run \`npm run fixture:fetch\`` },
    async (context) => {
      const app = createApp({ gitRoot, catalog: fixtureCatalog });
      context.after(() => app.close());

      const expected = execFileSync(
        'git',
        ['-C', path, 'diff', '--name-status', '--no-renames', '-z', merge.before, merge.landed],
        { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } },
      )
        .split('\0')
        .filter(Boolean)
        .reduce<{ status: string; path: string }[]>((files, field, index, fields) => {
          if (index % 2 === 0) files.push({ status: field, path: fields[index + 1] });
          return files;
        }, []);

      const response = await app.inject(`/api/repositories/${id}/merges/${number}/inventory`);
      const inventory = response.json<MergeInventory>();
      strictEqual(inventory.state, 'available');
      strictEqual(inventory.files.length, paths);
      deepStrictEqual(inventory.files, expected);
    },
  );
}
