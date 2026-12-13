// Indexes two merges of a generated monorepo with more than 20,000 source files: one that changes 120 modules and
// one that changes five of them again. Prints the index time, the files parsed and reused for each merge, and the
// process's peak resident memory, and fails when that peak exceeds the budget.
// Usage: node scripts/bench-impact.ts [--packages 20] [--files 1000] [--rss-mb 400]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectLandedChanges } from '../src/server/git/index.ts';
import { indexBudgets, indexRevision, type IndexStats } from '../src/server/indexing/index-revision.ts';
import { forgetWorkspaces } from '../src/server/packages/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { createDependentMonorepo } from '../tests/support/dependent-monorepo.ts';

const option = (name: string, fallback: number) => {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const rssBudgetMb = option('rss-mb', 400);

const repo = await createDependentMonorepo({ packages: option('packages', 20), fillerPerPackage: option('files', 1000) });
const data = mkdtempSync(join(tmpdir(), 'repo-master-bench-impact-'));
const store = openStore(join(data, 'bench.db'), []);
let peak = process.memoryUsage().rss;
const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
try {
  const budgets = indexBudgets();
  console.log(`fixture: ${repo.totalSourceFiles} source files; read budget ${mb(budgets.maxBytes)} MiB and ${budgets.maxCandidates} files`);
  for (const [label, revisions] of [['first merge', repo.first], ['second merge', repo.second]] as const) {
    const { files } = await inspectLandedChanges(repo.dir, revisions.before, revisions.landed);
    const stats: IndexStats = { parsed: 0, reused: 0, bytesRead: 0, rounds: 0 };
    const started = performance.now();
    const checked: number[] = [];
    for (const commit of [revisions.landed, revisions.before]) {
      const { snapshot } = await indexRevision({ graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit, changedPaths: files.map((file) => file.path), stats });
      checked.push(snapshot.coverage.search?.checked ?? 0);
    }
    console.log(
      `${label}: ${files.length} changed files, indexed in ${Math.round(performance.now() - started)} ms; ` +
        `${stats.parsed} files parsed, ${stats.reused} reused, ${Math.round(stats.bytesRead / 1024)} KiB read; dependents checked ${checked.join(' and ')}`,
    );
  }
} finally {
  clearInterval(sampler);
  store.close();
  forgetWorkspaces();
  repo.remove();
  rmSync(data, { recursive: true, force: true });
}
peak = Math.max(peak, process.resourceUsage().maxRSS * 1024);
console.log(`peak resident memory: ${mb(peak)} MiB (budget ${rssBudgetMb} MiB)`);
if (mb(peak) > rssBudgetMb) process.exitCode = 1;
