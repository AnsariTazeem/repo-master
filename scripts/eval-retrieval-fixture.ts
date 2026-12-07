import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { defaultCatalog } from '../src/server/merges/catalog.ts';
import { scoreQuestion, summarize, type RetrievalFixture } from '../src/server/retrieval/fixture-eval.ts';
import type { RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { openStore } from '../src/server/store/store.ts';

const fixturePath = resolve('tests/fixtures/retrieval-questions.json');
const outputPath = resolve(process.env.REPO_MASTER_EVAL_OUTPUT ?? '.cache/retrieval-eval.json');
const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');

/** Scores the labeled fixture questions through the merge-scoped retrieval route; prints per question and overall. */
export async function evaluateFixture(): Promise<void> {
  const store = openStore(':memory:', defaultCatalog);
  const app = createApp({ gitRoot, store, graph: store.graph });
  try {
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as RetrievalFixture;
    const scores = [];
    let ranker = '';
    for (const question of fixture.questions) {
      const merge = fixture.merges.find((candidate) => candidate.merge === question.merge)!;
      const response = await app.inject({
        method: 'POST',
        url: '/api/retrieve',
        payload: { repository: merge.repository, merge: question.merge, question: question.question, limit: 10 },
      });
      const result = response.json() as RetrievalResult;
      if (response.statusCode !== 200 || result.state !== 'available') {
        throw new Error(`Retrieval for ${question.id} was not available: ${'reason' in result ? result.reason : response.body}`);
      }
      ranker = result.baseline;
      scores.push(scoreQuestion(question, result.evidence, fixture));
    }

    const overall = summarize(scores);
    for (const score of scores) {
      process.stdout.write(`${score.id.padEnd(22)} recall@3 ${score.recallAt3.toFixed(2)}  (${score.found.length}/${score.required})${score.missed.length ? `  missed: ${score.missed.join(', ')}` : ''}\n`);
    }
    process.stdout.write(`overall recall@3: ${overall.macroRecallAt3.toFixed(3)} per question, ${overall.microRecallAt3.toFixed(3)} per required span\n`);

    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify({ ranker, overall, questions: scores }, null, 2)}\n`);
    process.stdout.write(`wrote ${outputPath}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await app.close();
    store.close();
  }
}
