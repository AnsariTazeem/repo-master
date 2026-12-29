import { fixtureCatalog } from '../tests/support/repository-fixtures.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../src/server/config/index.ts';
import { evaluationFixtureRoot } from '../src/server/config/evaluation-command.ts';
import { assertResidentGitEvaluation, commitPattern, requireCommit, runGit, withResidentGitEvaluation } from '../src/server/git/index.ts';
import type { RepositoryRecord } from '../src/server/repositories/index.ts';
import { createSemanticService, embedSettings } from '../src/server/embeddings/index.ts';
import { localGitPath } from '../src/server/merges/index.ts';
import type { SieCallOptions } from '../src/server/sie/index.ts';
import { createApp } from '../src/server/app.ts';
import { maxCandidates } from '../src/server/retrieval/baseline.ts';
import type { LabeledQuestionResult, LabeledReport } from '../src/server/retrieval/compare.ts';
import { scoreQuestion, type RetrievalFixture } from '../src/server/retrieval/fixture-eval.ts';
import type { RankOptions } from '../src/server/retrieval/rank.ts';
import type { RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { openStore } from '../src/server/store/store.ts';

export interface FixtureEvalOptions {
  /** `hybrid` reranks like `sie` and also searches the embedded code of each landed revision. */
  ranker: 'baseline' | 'sie' | 'hybrid';
  /** Replacement settings for the hosted reranker, mainly a `fetch` for tests. */
  rerank?: RankOptions;
  /** Replacement settings for the embedding calls of the hybrid ranker, mainly a `fetch` for tests. */
  embed?: SieCallOptions;
  gitRoot?: string;
  fixturePath?: string;
  /** Catalog override for synthetic local tests; the command always uses its fixed catalog. */
  catalog?: RepositoryRecord[];
  /** Scores only the first questions; used by tests. */
  maxQuestions?: number;
}

/** Check both pinned revision trees, including all nested trees and blobs.
 * The native OID-only output has no path quoting, and any missing, malformed
 * or failed/bounded stream makes the dataset unusable (not a lower score).
 * Gitlinks are not this repository's source objects. */
async function requireResidentFixture(gitRoot: string, catalog: RepositoryRecord[], fixture: RetrievalFixture, maxQuestions?: number) {
  const selected = new Map<string, Set<string>>();
  for (const question of fixture.questions.slice(0, maxQuestions)) {
    const refs = fixture.merges.filter((candidate) => candidate.merge === question.merge);
    const ref = refs.length === 1 ? refs[0] : undefined;
    const repository = ref && catalog.find((candidate) => `${candidate.owner}/${candidate.name}` === ref.repository);
    const merge = repository?.merges.find((candidate) => candidate.number === question.merge);
    const path = repository && localGitPath(gitRoot, repository);
    if (!path || !merge || merge.landed !== ref?.landed || !commitPattern.test(merge.before) || !commitPattern.test(merge.landed))
      throw new Error('A pinned evaluation fixture is unavailable or does not match the catalog.');
    const pins = selected.get(path) ?? new Set<string>();
    pins.add(merge.before); pins.add(merge.landed); selected.set(path, pins);
  }
  try {
    for (const [path, pins] of selected) for (const pin of pins) {
      await requireCommit(path, pin);
      const listing = (await runGit(path, ['rev-list','--objects','--no-object-names','--missing=print', `${pin}^{tree}`], {
        timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
      })).toString('utf8').split('\n');
      if (listing.pop() !== '' || !listing.length || listing.some((id) => id.length !== pin.length || !commitPattern.test(id)))
        throw new Error('Missing or incomplete tree objects.');
    }
  } catch {
    throw new Error('A pinned evaluation fixture is incomplete or unavailable. Populate the dedicated fixture cache with npm run fixture:fetch before evaluating.');
  }
}

/** Run the fixed-pool/provider and labeled evaluation only once the selected
 * fixture proves resident. Scope also guards against late missing objects.
 * All callers are developer commands/tests, not the application runtime. */
export async function withVerifiedEvaluationFixture<T>(options: FixtureEvalOptions, action: (evaluate: () => Promise<LabeledReport>) => Promise<T>): Promise<T> {
  return withResidentGitEvaluation(async () => {
    const gitRoot = resolve(options.gitRoot ?? evaluationFixtureRoot());
    const fixture = JSON.parse(readFileSync(resolve(options.fixturePath ?? 'tests/fixtures/retrieval-questions.json'), 'utf8')) as RetrievalFixture;
    const catalog = options.catalog ?? fixtureCatalog;
    await requireResidentFixture(gitRoot, catalog, fixture, options.maxQuestions);
    return action(async () => {
      const report = await evaluateResidentFixture(options, gitRoot, catalog, fixture);
      assertResidentGitEvaluation();
      // A failed allowed read can also be recovered by the application. Check
      // persistent fixture loss before returning a score, even if no fetch was demanded.
      await requireResidentFixture(gitRoot, catalog, fixture, options.maxQuestions);
      return report;
    });
  });
}

/** Scores the labeled fixture questions through the merge-scoped retrieval route. */
export function evaluateFixture(options: FixtureEvalOptions): Promise<LabeledReport> {
  return withVerifiedEvaluationFixture(options, evaluate => evaluate());
}

// The application may deliberately fall back after a Git read failure. A
// denied materialization must not spend on a subsequent labeled model call.
function evaluatedTransport(ranker: FixtureEvalOptions['ranker'], transport: typeof fetch = fetch): typeof fetch {
  return async (...args) => {
    assertResidentGitEvaluation();
    if (ranker === 'baseline') throw new Error('Hosted ranking was not requested.');
    return transport(...args);
  };
}

async function evaluateResidentFixture(options: FixtureEvalOptions, gitRoot: string, catalog: RepositoryRecord[], fixture: RetrievalFixture): Promise<LabeledReport> {
  const store = openStore(':memory:', catalog);
  const config = loadConfig();
  const semantic =
    options.ranker === 'hybrid'
      ? createSemanticService({
          embeddings: store.embeddings,
          graph: store.graph,
          settings: { ...embedSettings(config), ...options.embed, fetch: evaluatedTransport(options.ranker, options.embed?.fetch) },
          chunkCap: config.embeddings.chunkCap,
        })
      : undefined;
  const app = createApp({ gitRoot, store, graph: store.graph, rerank: { ...options.rerank, fetch: evaluatedTransport(options.ranker, options.rerank?.fetch) }, semantic: semantic?.search });
  try {
    const questions: LabeledQuestionResult[] = [];
    const embedded = new Set<string>();
    for (const question of fixture.questions.slice(0, options.maxQuestions)) {
      const merge = fixture.merges.find((candidate) => candidate.merge === question.merge)!;
      if (semantic && !embedded.has(merge.landed)) {
        // Embedding the landed revision is setup, so it is not part of the question's latency.
        embedded.add(merge.landed);
        const repository = catalog.find((candidate) => `${candidate.owner}/${candidate.name}` === merge.repository)!;
        const repositoryPath = localGitPath(gitRoot, repository)!;
        // A lexical request first, so the merge's revisions are indexed the way a live request indexes them.
        const setup = await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: merge.repository, merge: question.merge, question: question.question, ranker: 'baseline' } });
        assertResidentGitEvaluation();
        if (setup.statusCode !== 200 || (setup.json() as RetrievalResult).state !== 'available') throw new Error('The lexical setup for the labeled embedding was unavailable.');
        await semantic.embed({ repository: merge.repository, repositoryPath, commit: merge.landed });
      }
      const began = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/retrieve',
        payload: { repository: merge.repository, merge: question.merge, question: question.question, limit: 10, ranker: options.ranker === 'baseline' ? 'baseline' : 'sie' },
      });
      const latencyMs = Math.round((performance.now() - began) * 100) / 100;
      const result = response.json() as RetrievalResult;
      if (response.statusCode !== 200 || result.state !== 'available') {
        throw new Error(`Retrieval for ${question.id} was not available: ${'reason' in result ? result.reason : response.body}`);
      }
      const score = scoreQuestion(question, result.evidence, fixture);
      questions.push({
        id: score.id,
        question: score.question,
        found: score.found.length,
        required: score.required,
        recallAt3: score.recallAt3,
        latencyMs,
        ranker: result.ranker,
        hybrid: result.search.mode === 'hybrid',
        ...(result.search.reason ? { searchReason: result.search.reason } : {}),
        pool: result.evidence.slice(0, maxCandidates).map((item) => item.id).sort(),
        top3: score.top,
        missed: score.missed,
      });
    }
    const found = questions.reduce((sum, item) => sum + item.found, 0);
    const required = questions.reduce((sum, item) => sum + item.required, 0);
    return {
      ranker: options.ranker,
      macroRecallAt3: questions.length ? questions.reduce((sum, item) => sum + item.recallAt3, 0) / questions.length : 0,
      microRecallAt3: required ? found / required : 0,
      found,
      required,
      questions,
    };
  } finally {
    await app.close();
    store.close();
  }
}
