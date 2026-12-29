// Writes one measured ranker. Saved comparison reports are not new provider measurements.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluationFixtureRoot } from '../src/server/config/evaluation-command.ts';
import { evaluateRanker, type EvalCase } from '../src/server/retrieval/evaluate.ts';
import { withVerifiedEvaluationFixture } from './eval-retrieval-fixture.ts';
import type { RepositoryRecord } from '../src/server/repositories/index.ts';
import { compareLabeled, formatComparison, hybridFallsBehind, type LabeledReport } from '../src/server/retrieval/compare.ts';

type Ranker = 'baseline' | 'sie' | 'hybrid';
const reportFile = (ranker: Ranker) => resolve('.cache', `retrieval-eval-${ranker}.json`);

/** A previous run must have the same fixed evaluation inputs, question set and valid result shape. */
function savedComparable(ranker: Ranker, dataset: string, current: LabeledReport): LabeledReport | undefined {
  const path = reportFile(ranker);
  if (!existsSync(path)) return undefined;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as { dataset?: unknown; labeled?: LabeledReport };
    const other = saved.labeled;
    const valid = saved.dataset === dataset && other?.ranker === ranker && Array.isArray(other.questions) &&
      other.questions.length === current.questions.length &&
      other.questions.every((row, i) => {
        const now = current.questions[i];
        return row.id === now.id && row.question === now.question && row.required === now.required &&
          Number.isSafeInteger(row.found) && row.found >= 0 && row.found <= row.required &&
          Array.isArray(row.pool) && row.ranker.status === 'ok';
      }) && other.required === current.required &&
      other.found === other.questions.reduce((sum, row) => sum + row.found, 0);
    if (valid) return other;
  } catch { /* Old, malformed or unavailable report is not evidence about this run. */ }
  process.stdout.write(`Skipped incompatible saved ${ranker} comparison.\n`);
}

/** Run the selected mode only; the lexical invocation never reads saved hosted reports. */
export async function runEvaluation(ranker: Ranker, catalog?: RepositoryRecord[]): Promise<void> {
  const fixed = readFileSync(resolve(import.meta.dirname, 'retrieval-eval-cases.json'));
  const fixturePath = resolve('tests/fixtures/retrieval-questions.json');
  const dataset = createHash('sha256').update(fixed).update('\0').update(readFileSync(fixturePath)).digest('hex');
  const cases = JSON.parse(fixed.toString('utf8')) as EvalCase[];
  return withVerifiedEvaluationFixture({ ranker, gitRoot: evaluationFixtureRoot(), fixturePath, catalog }, async evaluate => {
    mkdirSync(resolve('.cache'), { recursive: true });

    // Fixed pools hold no code to embed; hybrid is only scored on the labeled questions.
    const report = ranker === 'hybrid' ? undefined : await evaluateRanker(cases, ranker);
    if (report) {
      process.stdout.write(
        `${ranker}: recall@3 ${report.found}/${report.required} = ${report.recallAt3.toFixed(3)}, median latency ${report.medianLatencyMs} ms\n`,
      );
      const failed = report.questions.filter((item) => item.status !== 'ok');
      if (failed.length) {
        console.error(`${failed.length} question(s) fell back to the baseline order: ${failed[0].reason}`);
        process.exitCode = 1;
      }
    }

    const labeled = await evaluate();
    const output = reportFile(ranker);
    writeFileSync(output, `${JSON.stringify({ ...report, labeled, dataset }, null, 2)}\n`);
    process.stdout.write(
      `${ranker}: labeled questions recall@3 ${labeled.found}/${labeled.required}, ${labeled.macroRecallAt3.toFixed(3)} per question\nWrote ${output}\n`,
    );
    const fellBack = labeled.questions.filter((item) => item.ranker.status !== 'ok');
    if (fellBack.length) {
      console.error(`${fellBack.length} labeled question(s) fell back to the baseline order: ${fellBack[0].ranker.reason}`);
      process.exitCode = 1;
    }
    const lexicalOnly = ranker === 'hybrid' ? labeled.questions.filter((item) => item.ranker.status === 'ok' && !item.hybrid) : [];
    if (lexicalOnly.length) {
      console.error(`${lexicalOnly.length} labeled question(s) were not searched by meaning: ${lexicalOnly[0].searchReason ?? 'embeddings were not ready'}`);
      process.exitCode = 1;
    }

    if (ranker === 'baseline') {
      process.stdout.write('Current run: lexical baseline only. Hosted rankers were not requested.\n');
      return;
    }
    if (process.exitCode) return;
    if (ranker === 'sie') {
      const baseline = savedComparable('baseline', dataset, labeled);
      if (!baseline) return;
      const comparison = compareLabeled(baseline, labeled);
      const target = resolve('.cache', 'retrieval-compare.json');
      writeFileSync(target, `${JSON.stringify(comparison, null, 2)}\n`);
      process.stdout.write(`\nComparison with previously saved lexical baseline (not run again):\n${formatComparison(comparison)}\nWrote ${target}\n`);
    } else {
      const rerank = savedComparable('sie', dataset, labeled);
      if (!rerank) return;
      process.stdout.write(`Comparison with previously saved reranker: ${rerank.found}/${rerank.required}; current hybrid: ${labeled.found}/${labeled.required}.\n`);
      if (hybridFallsBehind({ rerank, hybrid: labeled })) {
        console.error('Hybrid search found fewer required spans than the saved reranking run.');
        process.exitCode = 1;
      }
    }
  });
}
