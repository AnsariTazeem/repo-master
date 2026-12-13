import { resolve } from 'node:path';
import type { RepositoryRecord } from '../../src/server/repositories/catalog.ts';

export const fixtureGitRoot = resolve(process.env.REPO_MASTER_FIXTURE_GIT_ROOT ?? process.env.REPO_MASTER_GIT_ROOT ?? '.cache/fixtures/git');

export const fixtureMerge = { owner: 'RocketChat', name: 'Rocket.Chat', number: 40991 } as const;

export const fixtureCatalog: RepositoryRecord[] = [
  {
    owner: 'RocketChat',
    name: 'Rocket.Chat',
    defaultBranch: 'develop',
    merges: [
      {
        number: 40991,
        url: 'https://github.com/RocketChat/Rocket.Chat/pull/40991',
        before: '73e12e1707baea845395e0582892f65456598672',
        landed: '096b993ac674a676a7a6d169f45d5c157f1872db',
        basis: 'squash',
        mergedAt: '2026-06-19T13:02:58Z',
      },
      {
        number: 43647,
        url: 'https://github.com/RocketChat/Rocket.Chat/pull/43647',
        before: '16ddde914dd9bc6680f8877117e4b517408174b0',
        landed: '370295b5a1d4c81b56505c5c8136f6624eecb6f6',
        basis: 'merge-commit',
      },
    ],
  },
  {
    owner: 'cli',
    name: 'cli',
    defaultBranch: 'trunk',
    merges: [
      {
        number: 15238,
        url: 'https://github.com/cli/cli/pull/15238',
        before: '0ad2a63ac09cdab3dca1c2bd36fc4f3c09767940',
        landed: '5f8ac9e06ca509c0f71babc294e1f9b243e800c5',
        basis: 'merge-commit',
      },
    ],
  },
];
