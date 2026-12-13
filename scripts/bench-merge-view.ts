// Times the merged pull request view on the pinned fixture with a stand-in model: a first open after a background
// summary was written, and a second open. Prints server time per open and fails above 100 ms and 50 ms.
// Usage: REPO_MASTER_GIT_ROOT=<fixtures> npm run bench:merge-view (the script sets a stand-in key for the local model).
import { createApp } from '../src/server/app.ts';
import { createSummaryService } from '../src/server/summary/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { createViewService, summaryJobWriter } from '../src/server/views/index.ts';
import { fakeOverview, startFakeSie } from '../tests/support/fake-sie.ts';
import { fixtureCatalog, fixtureGitRoot } from '../tests/support/repository-fixtures.ts';

const owner = 'RocketChat';
const name = 'Rocket.Chat';
const number = 40991;
const limits = { first: 100, second: 50 };

const sie = await startFakeSie();
const store = openStore(':memory:', fixtureCatalog);
const budget = { inputTokens: 1_000_000, outputTokens: 100_000 };
const summaries = createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { baseUrl: sie.url, usage: store.sieUsage }, budget });
const record = fixtureCatalog.find((repository) => repository.name === name)!;
sie.chatContent = fakeOverview(['apps/meteor/client/views/room/hooks/useOpenRoom.ts']);
const app = createApp({ gitRoot: fixtureGitRoot, store, graph: store.graph, summaries, sieUsage: store.sieUsage, sieBudget: budget, viewCache: store.viewCache });
try {
  // The background job: it computes the view and writes the summary before any visitor asks.
  const views = createViewService({ gitRoot: fixtureGitRoot, graph: store.graph, cache: store.viewCache, summaries, awaitingIndex: () => undefined });
  const began = performance.now();
  const outcome = await summaryJobWriter(store, views)({ owner, name, number });
  const background = performance.now() - began;
  if (outcome !== 'written') throw new Error(`The background summary was not written (${outcome}).`);

  const open = async () => {
    const started = performance.now();
    const response = await app.inject(`/api/repositories/${owner}/${name}/merges/${number}/view`);
    const wall = performance.now() - started;
    const body = response.json();
    if (response.statusCode !== 200 || body.summary?.state !== 'ready') throw new Error(`Unexpected view answer ${response.statusCode} ${body.summary?.state}`);
    const total = /total;dur=([\d.]+)/.exec(String(response.headers['server-timing']))?.[1];
    return { wall, server: Number(total ?? wall), bytes: response.rawPayload.length };
  };
  const first = await open();
  const second = await open();
  const ms = (value: number) => `${value.toFixed(1)} ms`;
  process.stdout.write(
    [
      `Background summary job  ${ms(background)}`,
      `First open              ${ms(first.server)} server time (limit ${limits.first} ms), ${first.bytes} bytes`,
      `Second open             ${ms(second.server)} server time (limit ${limits.second} ms)`,
      '',
    ].join('\n'),
  );
  if (first.server >= limits.first || second.server >= limits.second) process.exitCode = 1;
} finally {
  await app.close();
  await sie.close();
  store.close();
}
