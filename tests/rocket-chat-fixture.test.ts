// Integration check against the public Rocket.Chat fixture. Populate it with `npm run fixture:fetch`.
import { deepStrictEqual } from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { defaultCatalog } from '../src/server/repositories/catalog.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const fixturePresent = existsSync(localRepositoryPath(gitRoot, defaultCatalog[0]));

test(
  'Rocket.Chat #40991 inventory matches the known landed files',
  { skip: fixturePresent ? false : 'Rocket.Chat fixture missing; run `npm run fixture:fetch`' },
  async (context) => {
    const app = createApp({ gitRoot });
    context.after(() => app.close());

    const response = await app.inject('/api/repositories/RocketChat/Rocket.Chat/merges/40991/inventory');
    deepStrictEqual(response.json(), {
      repository: 'RocketChat/Rocket.Chat',
      merge: 40991,
      comparison: {
        before: '73e12e1707baea845395e0582892f65456598672',
        landed: '096b993ac674a676a7a6d169f45d5c157f1872db',
      },
      state: 'available',
      files: [
        { status: 'A', path: '.changeset/short-mice-cover.md' },
        { status: 'M', path: 'apps/meteor/client/views/room/hooks/useOpenRoom.ts' },
        { status: 'M', path: 'apps/meteor/client/views/room/providers/RoomProvider.tsx' },
      ],
      lineCounts: {
        '.changeset/short-mice-cover.md': { added: 5, removed: 0 },
        'apps/meteor/client/views/room/hooks/useOpenRoom.ts': { added: 16, removed: 1 },
        'apps/meteor/client/views/room/providers/RoomProvider.tsx': { added: 1, removed: 1 },
      },
    });
  },
);
