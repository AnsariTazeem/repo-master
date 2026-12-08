import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../src/server/config/index.ts';
import { createApp } from '../src/server/app.ts';
import { defaultCatalog } from '../src/server/repositories/catalog.ts';
import { maxCandidates } from '../src/server/retrieval/baseline.ts';
import type { LabeledQuestionResult, LabeledReport } from '../src/server/retrieval/compare.ts';
import { scoreQuestion, type RetrievalFixture } from '../src/server/retrieval/fixture-eval.ts';
import type { RankOptions } from '../src/server/retrieval/rank.ts';
import type { RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { openStore } from '../src/server/store/store.ts';

export interface FixtureEvalOptions {
  ranker: 'baseline' | 'sie';
  /** Replacement settings for the hosted reranker, mainly a `fetch` for tests. */
  rerank?: RankOptions;
  gitRoot?: string;
  fixturePath?: string;
  /** Scores only the first questions; used by tests. */
  maxQuestions?: number;
}

/**
 * Scores the labeled fixture questions through the merge-scoped retrieval route with one ranker. Every
 * ranker reads the same candidate pool: the first `maxCandidates` baseline results of each question.
 */
export async function evaluateFixture(options: FixtureEvalOptions): Promise<LabeledReport> {
  const gitRoot = resolve(options.gitRoot ?? loadConfig().gitRoot);
  const fixture = JSON.parse(readFileSync(resolve(options.fixturePath ?? 'tests/fixtures/retrieval-questions.json'), 'utf8')) as RetrievalFixture;
  const store = openStore(':memory:', defaultCatalog);
  const app = createApp({ gitRoot, store, graph: store.graph, rerank: options.rerank });
  try {
    const questions: LabeledQuestionResult[] = [];
    for (const question of fixture.questions.slice(0, options.maxQuestions)) {
      const merge = fixture.merges.find((candidate) => candidate.merge === question.merge)!;
      const began = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/retrieve',
        payload: { repository: merge.repository, merge: question.merge, question: question.question, limit: 10, ranker: options.ranker },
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
