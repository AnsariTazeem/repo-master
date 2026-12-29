import { StorageCapacityError } from '../capacity/index.ts';
import { assertRepositoryFence, scopedRepositoryKey } from '../access/index.ts';
// One view of a merged pull request: status, changed files, overview, impact and the written summary. The parts
// that depend only on the pinned revisions are computed once, shared between concurrent requests and cached.
import { buildImpactReport, buildOverviewReport } from '../analysis/index.ts';
import type { ImpactResult, OverviewResult } from '../analysis/index.ts';
import type { GraphStore } from '../indexing/index.ts';
import { type IndexStatusBody, type MergeInventory, indexStatusBody, readMergeInventory } from '../merges/index.ts';
import { type CatalogSource, type MergeRecord, type RepositorySummaryRecord, type RepositoryComparisonInput, repositoryId, useRepository } from '../repositories/index.ts';
import { transientAdmissionFallback, type SummaryOutcome, type SummaryRequest, type SummaryService } from '../summary/index.ts';
import type { ViewCache, ViewKey } from './cache.ts';
import { summaryInput } from './prepare-summary.ts';

/** The written summary as the view reports it: ready, still being written, or the reason it stands aside. */
export type ViewSummary =
  | Omit<Extract<SummaryOutcome, { state: 'ready' }>, 'cached'>
  | Exclude<SummaryOutcome, { state: 'ready' }>
  | { state: 'pending' };

export interface ViewParts {
  status: IndexStatusBody;
  files: MergeInventory;
  overview: OverviewResult | object;
  impact: ImpactResult | object;
}

export interface MergeView extends ViewParts {
  state: 'available';
  repository: string;
  merge: number;
  summary: ViewSummary;
}

export interface MergeViewResult {
  view: MergeView;
  /** True when every part is fixed by the pinned revisions, so the response may be cached for good. */
  pinned: boolean;
  source: 'cache' | 'shared' | 'computed';
  computeMs: number;
  /** Per-part wall-clock times in milliseconds; absent when the view was served from cache. */
  partMs?: { files: number; overview: number; impact: number };
}

export interface ViewServiceOptions {
  gitRoot?: string;
  graph?: GraphStore;
  patchLimit?: number;
  cache: ViewCache;
  summaries?: SummaryService;
  /** Answer for a merge whose background indexing has not finished; such parts are never cached. */
  awaitingIndex: (repository: RepositorySummaryRecord, merge: MergeRecord) => object | undefined;
  /** Replaces the reads behind a view; tests use it to count them. */
  compute?: (repository: RepositorySummaryRecord, merge: MergeRecord) => Promise<Pick<ViewParts, 'files' | 'overview' | 'impact'>>;
  /** How long a failed summary is reported before the model is asked again. */
  failureHoldMs?: number;
  now?: () => number;
}

const unavailableOutcome: SummaryOutcome = { state: 'fallback', reason: 'unavailable', message: 'The summary is unavailable; showing the computed overview' };
const unavailable: ViewSummary = unavailableOutcome;

export function createViewService(options: ViewServiceOptions) {
  const { gitRoot, graph, patchLimit, cache, summaries, awaitingIndex, failureHoldMs = 30_000, now = Date.now } = options;
  const computing = new Map<string, Promise<{ parts: ViewParts; pinned: boolean; source: 'cache' | 'computed'; ms: number; capacityDeferred?: boolean; partMs?: { files: number; overview: number; impact: number } }>>();
  const writing = new Map<string, Promise<SummaryOutcome>>();
  const failed = new Map<string, { outcome: SummaryOutcome; until: number }>();
  const stats = { hits: 0, misses: 0 };

  const read =
    options.compute
      ? async (repository: RepositorySummaryRecord, merge: MergeRecord) => {
          const result = await options.compute!(repository, merge);
          return { ...result, partMs: undefined as { files: number; overview: number; impact: number } | undefined };
        }
      : async (repository: RepositorySummaryRecord, merge: MergeRecord) => {
          const timed = async <T>(read: () => Promise<T>) => {
            const start = performance.now();
            const value = await read();
            return { value, ms: performance.now() - start };
          };
          const files = await timed(() => readMergeInventory(gitRoot, repository, merge));
          const [overview, impact] = await Promise.all([
            timed(() => buildOverviewReport(repository, merge, { gitRoot, graph })),
            timed(() => buildImpactReport(repository, merge, { gitRoot, graph })),
          ]);
          return {
            files: files.value,
            overview: overview.value,
            impact: impact.value,
            partMs: { files: files.ms, overview: overview.ms, impact: impact.ms },
          };
        };

  async function compute(repository: RepositorySummaryRecord, merge: MergeRecord, key: ViewKey) {
    assertRepositoryFence();
    const began = performance.now();
    const waiting = awaitingIndex(repository, merge);
    if (waiting) {
      const files = await readMergeInventory(gitRoot, repository, merge);
      assertRepositoryFence();
      const parts: ViewParts = { status: indexStatusBody(repository, merge), files, overview: waiting, impact: waiting };
      return { parts, pinned: false, source: 'computed' as const, ms: performance.now() - began };
    }
    const stored = cache.get(key);
    if (stored) {
      try {
        return { parts: JSON.parse(stored) as ViewParts, pinned: true, source: 'cache' as const, ms: performance.now() - began };
      } catch {
        // An unreadable row is recomputed and replaced.
      }
    }
    const { files, overview, impact, partMs } = await read(repository, merge);
    assertRepositoryFence();
    const parts: ViewParts = { status: indexStatusBody(repository, merge), files, overview, impact };
    const whole = [parts.files, parts.overview, parts.impact].every((part) => (part as { state?: string }).state === 'available');
    let capacityDeferred = false;
    if (whole) {
      try { cache.put(key, JSON.stringify(parts)); }
      catch (error) {
        if (!(error instanceof StorageCapacityError)) throw error;
        // Freshly computed read-only evidence remains useful, but it is not a
        // pinned cached receipt and must not trigger paid summary generation.
        capacityDeferred = true;
      }
    }
    return { parts, pinned: whole && !capacityDeferred, capacityDeferred, source: 'computed' as const, ms: performance.now() - began, partMs };
  }

  const request = (repository: RepositorySummaryRecord, merge: MergeRecord) => ({
    repository: repositoryId(repository),
    merge: merge.number,
    before: merge.before,
    landed: merge.landed,
  });

  /** Writes the summary, or joins the write already running for the same revision. */
  function write(repository: RepositorySummaryRecord, merge: MergeRecord, takeVisitorCap: SummaryRequest['takeVisitorCap']): Promise<SummaryOutcome> {
    assertRepositoryFence();
    const key = summaries!.cacheKey(request(repository, merge));
    const running = writing.get(key);
    if (running) return running.then(outcome => { assertRepositoryFence(); return outcome; });
    const work = summaries!
      .summarize({ ...request(repository, merge), prepare: summaryInput(repository, merge, { gitRoot, graph, patchLimit }), takeVisitorCap })
      .catch((error): SummaryOutcome => {
        if (error instanceof StorageCapacityError) throw error;
        return unavailableOutcome;
      })
      .then((outcome) => {
        assertRepositoryFence();
        if (outcome.state === 'fallback' && outcome.reason !== 'visitor-cap' && outcome !== transientAdmissionFallback) failed.set(key, { outcome, until: now() + failureHoldMs });
        return outcome;
      })
      .finally(() => writing.delete(key));
    writing.set(key, work);
    return work;
  }

  /** The view carries only what the stored record fixes; a ready summary is always read back from the store. */
  function storedSummary(repository: RepositorySummaryRecord, merge: MergeRecord): ViewSummary | undefined {
    const stored = summaries?.peek(request(repository, merge));
    return stored && { state: 'ready', summary: stored.summary, model: stored.model, generatedAt: stored.generatedAt };
  }

  async function summaryOf(repository: RepositorySummaryRecord, merge: MergeRecord, takeVisitorCap: SummaryRequest['takeVisitorCap']): Promise<ViewSummary> {
    assertRepositoryFence();
    if (!summaries) return unavailable;
    const stored = storedSummary(repository, merge);
    if (stored) return stored;
    const key = summaries.cacheKey(request(repository, merge));
    const hold = failed.get(key);
    if (hold && hold.until > now() && !writing.has(key)) return hold.outcome;
    const work = write(repository, merge, takeVisitorCap);
    // A refusal such as an exhausted budget settles at once; a model call is still pending after one turn of the loop.
    let outcome: SummaryOutcome | undefined;
    try {
      outcome = await Promise.race([work, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]);
    } catch (error) {
      if (!(error instanceof StorageCapacityError)) throw error;
      failed.set(key,{outcome:unavailableOutcome,until:now()+error.retryAfterSeconds*1000});
      return unavailable;
    }
    assertRepositoryFence();
    if (!outcome) return { state: 'pending' };
    if (outcome.state !== 'ready') return outcome;
    return storedSummary(repository, merge) ?? { state: 'pending' };
  }

  async function getParts(repository: RepositorySummaryRecord, merge: MergeRecord) {
    const key: ViewKey = { repository: scopedRepositoryKey(repositoryId(repository)), merge: merge.number, before: merge.before, landed: merge.landed };
    const id = `${key.repository}#${key.merge}#${key.before}#${key.landed}`;
    let work = computing.get(id);
    const shared = Boolean(work);
    if (!work) {
      work = compute(repository, merge, key).finally(() => computing.delete(id));
      computing.set(id, work);
    }
    const done = await work;
    assertRepositoryFence();
    return { done, shared };
  }

  return {
    /** Stores revision-dependent parts without generating a written summary. */
    async warm(repository: RepositoryComparisonInput, merge: MergeRecord): Promise<boolean> {
      const { done } = await getParts(repository, merge);
      if (done.capacityDeferred) throw new StorageCapacityError();
      return done.pinned;
    },

    async view(
      repository: RepositoryComparisonInput,
      merge: MergeRecord,
      { takeVisitorCap = () => undefined }: { takeVisitorCap?: SummaryRequest['takeVisitorCap'] } = {},
    ): Promise<MergeViewResult> {
      const { done, shared } = await getParts(repository, merge);
      if (done.source === 'cache' || shared) stats.hits += 1;
      else stats.misses += 1;
      const indexing = (done.parts.overview as { state?: string }).state === 'indexing';
      const summary: ViewSummary = indexing ? { state: 'pending' }
        : done.capacityDeferred ? storedSummary(repository, merge) ?? unavailable
        : await summaryOf(repository, merge, takeVisitorCap);
      assertRepositoryFence();
      return {
        view: { state: 'available', repository: repositoryId(repository), merge: merge.number, ...done.parts, summary },
        // Pinned only when every part comes from stored, revision-keyed data.
        pinned: done.pinned && summary.state === 'ready' && storedSummary(repository, merge)?.state === 'ready',
        source: shared ? 'shared' : done.source,
        computeMs: done.ms,
        ...(done.partMs ? { partMs: done.partMs } : {}),
      };
    },

    /** Writes the summary for the background queue, sharing a write already running for a visitor. */
    generate: (repository: RepositoryComparisonInput, merge: MergeRecord) => write(repository, merge, () => undefined),

    stats: () => ({ ...stats, hitRate: stats.hits + stats.misses ? stats.hits / (stats.hits + stats.misses) : null }),
  };
}

export type ViewService = ReturnType<typeof createViewService>;

/** The background queue's way to write one merge's summary: finds the stored merge and shares writes already running. */
export const summaryJobWriter =
  (source: CatalogSource, views: Pick<ViewService, 'generate' | 'view'>) =>
  async ({ owner, name, number }: { owner: string; name: string; number: number }): Promise<'written' | 'unavailable' | 'budget'> => {
    const repository = useRepository(source, owner, name);
    const merge = repository?.merges.find((candidate) => candidate.number === number);
    if (!repository || !merge) return 'unavailable';
    // Computing the view first leaves the changed files and impact cached for the first visitor.
    await views.view(repository, merge).catch(() => undefined);
    const outcome = await views.generate(repository, merge);
    if (outcome.state === 'ready') return 'written';
    return outcome.reason === 'daily-budget' ? 'budget' : 'unavailable';
  };
