import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readTreeLevel } from '../src/server/git/index.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { findRepository } from '../src/server/repositories/catalog.ts';
import { openStore } from '../src/server/store/store.ts';
import { createManyPullsRemote } from './support/many-pulls-remote.ts';

type Context = { after(fn: () => void | Promise<void>): void };

/** Puts a `git` in front of the real one on PATH that records every invocation. */
function recordGit(context: Context) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-gitlog-'));
  const log = join(dir, 'calls.log');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\nexec '${real}' "$@"\n`);
  chmodSync(join(dir, 'git'), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous}`;
  context.after(() => {
    process.env.PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return { fetches: () => readFileSync(log, 'utf8').split('\n').filter((line) => / fetch /.test(` ${line} `) && !line.includes('rev-parse')).length };
}

function setup(context: Context, options: { pulls?: number; concurrency?: number; delayMs?: number; listing?: () => Promise<void>; now?: () => number } = {}) {
  const remote = createManyPullsRemote(options.pulls ?? 30);
  const work = mkdtempSync(join(tmpdir(), 'repo-master-fast-'));
  const store = openStore(':memory:', []);
  const github = remote.github({ delayMs: options.delayMs, listing: options.listing });
  const queued: number[] = [];
  const importer = createImporter({
    store,
    github: github.client,
    gitRoot: work,
    remoteUrl: () => remote.path,
    retryDelayMs: 0,
    mergeConcurrency: options.concurrency,
    now: options.now,
    onIndexQueued: () => queued.push(store.claimIndexJob(Date.now() + 1000, 1e9)?.number ?? -1),
  });
  context.after(async () => {
    await importer.idle();
    store.close();
    remote.cleanup();
    rmSync(work, { recursive: true, force: true });
  });
  const enqueue = () => store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, 0);
  return { remote, work, store, github, importer, queued, enqueue, repository: () => findRepository(store, 'acme', 'widgets')! };
}

test('the repository is browsable at the branch head before any merge is resolved', async (context) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { remote, work, store, importer, enqueue, repository, github } = setup(context, { listing: () => gate });
  enqueue();
  importer.kick();
  for (let i = 0; i < 400 && repository().status !== 'browsable'; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  const early = repository();
  strictEqual(early.status, 'browsable');
  strictEqual(early.headRevision, remote.head());
  strictEqual(early.merges.length, 0);
  strictEqual(github.stats.pullCalls.length, 0);
  const app = createApp({ store, gitRoot: work });
  context.after(() => app.close());
  const listed = (await app.inject('/api/repositories')).json().repositories[0];
  strictEqual(listed.status, 'browsable');
  strictEqual(listed.headRevision, remote.head());
  const tree = await readTreeLevel(localRepositoryPath(work, early), early.headRevision!, '');
  strictEqual(tree.state, 'ok');
  ok(tree.state === 'ok' && tree.tree.entries.some((entry) => entry.name === 'README.md'));

  release();
  await importer.idle();
  strictEqual(repository().status, 'ready');
  strictEqual(repository().merges.length, 30);
  deepStrictEqual(repository().mergeProgress, { done: 30, total: 30 });
});

test('merges resolve with bounded concurrency and a bounded number of fetches', async (context) => {
  const { fetches } = recordGit(context);
  const { importer, enqueue, repository, github } = setup(context, { concurrency: 4 });
  enqueue();
  await importer.drain();
  strictEqual(repository().status, 'ready');
  strictEqual(repository().merges.every((merge) => merge.status === 'ready' && !merge.basis && merge.label?.includes('first-parent')), true);
  ok(github.stats.peak <= 4, `peak ${github.stats.peak}`);
  ok(github.stats.peak >= 2, `peak ${github.stats.peak}`);
  // One fetch for the branch head and one per group of merges that are resolved together, far fewer than 30.
  ok(fetches() <= 12, `${fetches()} fetches`);
  ok(fetches() >= 2);
});

test('merges are published newest first', async (context) => {
  const { importer, enqueue, queued } = setup(context, { concurrency: 4 });
  enqueue();
  await importer.drain();
  deepStrictEqual(queued, Array.from({ length: 30 }, (_, index) => 30 - index));
});

test('an import interrupted while resolving merges resumes with the merges still open', async (context) => {
  let clock = 0;
  const { store, github, importer, enqueue, repository } = setup(context, { now: () => clock });
  const { repositoryId } = enqueue();
  // A first attempt got as far as the branch head and three merges, then its process went away.
  const interrupted = store.claimJob(clock, 1000)!;
  store.setBrowsable(repositoryId, 'a'.repeat(40));
  for (const number of [30, 29, 28]) {
    store.publishImportedMerge(interrupted, { number, url: `https://github.com/acme/widgets/pull/${number}`, before: 'b'.repeat(40), landed: 'c'.repeat(40), basis: 'squash', status: 'ready' }, 0);
  }
  store.saveMerge(repositoryId, { number: 27, url: 'https://github.com/acme/widgets/pull/27', before: '', landed: '', status: 'importing' });
  strictEqual(repository().status, 'browsable');

  clock = 5000;
  await importer.drain();
  strictEqual(repository().status, 'ready');
  strictEqual(repository().merges.length, 30);
  deepStrictEqual([...github.stats.pullCalls].sort((a, b) => a - b), Array.from({ length: 27 }, (_, index) => index + 1));
  strictEqual(repository().merges.find((merge) => merge.number === 30)?.landed, 'c'.repeat(40));
});

test('a small first page is listed before the full listing', async (context) => {
  const { importer, enqueue, github } = setup(context, { concurrency: 4 });
  const limits: number[] = [];
  const original = github.client.mergedPulls;
  github.client.mergedPulls = (...args) => {
    limits.push(args[3]);
    return original(...args);
  };
  enqueue();
  await importer.drain();
  strictEqual(limits[0], 10);
  ok(limits.length >= 2 && limits[1] > 10);
});
