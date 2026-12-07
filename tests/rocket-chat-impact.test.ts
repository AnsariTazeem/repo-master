// Integration check against the public Rocket.Chat and GitHub CLI fixtures. Populate them with `npm run fixture:fetch`.
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { ImpactReport } from '../src/server/impact/report.ts';
import { openStore } from '../src/server/store/store.ts';

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const room = 'apps/meteor/client/views/room';

test('Rocket.Chat #40991 impact reaches RoomRoute and both openers within two hops with evidenced paths', async (context) => {
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });

  const response = await app.inject('/api/repositories/RocketChat/Rocket.Chat/merges/40991/impact');
  strictEqual(response.statusCode, 200);
  const report = response.json() as ImpactReport;
  strictEqual(report.state, 'available');

  const changed = report.findings.filter((finding) => finding.changed.scope === 'symbol').map((finding) => finding.changed.id);
  ok(changed.includes(`symbol:${room}/hooks/useOpenRoom.ts#useOpenRoom`), changed.join(', '));
  ok(changed.includes(`symbol:${room}/providers/RoomProvider.tsx#RoomProvider`), changed.join(', '));

  const dependents = new Map<string, { hops: number; steps: string[] }>();
  for (const finding of report.findings) {
    for (const dependent of finding.dependents) {
      ok(dependent.hops <= 2);
      strictEqual(dependent.path.length, dependent.hops);
      for (const step of dependent.path) {
        ok(step.span.startLine > 0 && step.path && step.revision === report.comparison.landed);
      }
      const known = dependents.get(dependent.node.name);
      if (!known || dependent.hops < known.hops) {
        dependents.set(dependent.node.name, { hops: dependent.hops, steps: dependent.path.map((step) => `${step.from.name}-${step.kind}->${step.to.name}`) });
      }
    }
  }
  for (const name of ['RoomRoute', 'RoomOpener', 'RoomOpenerEmbedded']) ok(dependents.has(name), `${name} is a dependent`);
  strictEqual(dependents.get('RoomOpener')!.hops, 1);
  strictEqual(dependents.get('RoomOpenerEmbedded')!.hops, 1);
  strictEqual(dependents.get('RoomRoute')!.hops, 2);
  deepStrictEqual(dependents.get('RoomOpenerEmbedded')!.steps.length, 1);
  ok(report.coverage.limits.some((limit) => limit.kind === 'unindexed-language' && limit.language === 'Markdown'));
});

test('GitHub CLI #15238 stays file-level and labels Go as unavailable for symbol traversal', async (context) => {
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });

  const report = (await app.inject('/api/repositories/cli/cli/merges/15238/impact')).json() as ImpactReport;
  strictEqual(report.state, 'available');
  ok(report.findings.length > 0 && report.findings.every((finding) => finding.changed.scope === 'file' && finding.traversal === 'unavailable'));
  const go = report.coverage.limits.find((limit) => limit.language === 'Go')!;
  strictEqual(go.detail, 'Symbol traversal is unavailable for Go; these changes stay file-level.');
  ok(go.paths.includes('pkg/cmd/pr/pr.go'));
});
