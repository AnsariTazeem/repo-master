// Runs the fixed retrieval questions over the fixed candidate pools and writes recall@3 and latency to .cache/.
// The labeled merge questions are scored three ways: lexical, rerank only, and hybrid (semantic matches fused
// with lexical ones) plus rerank. Without --ranker, lexical always runs and the two SIE rankers run when
// SIE_API_KEY is set. The three recall figures are printed together from the reports found in .cache/.
// Usage: npm run eval:retrieval -- [--ranker baseline|sie|hybrid]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateRanker, type EvalCase } from '../src/server/retrieval/evaluate.ts';
import { evaluateFixture } from './eval-retrieval-fixture.ts';
import { compareLabeled, formatComparison, formatRecallSummary, hybridFallsBehind, type LabeledReport, type RecallSummary } from '../src/server/retrieval/compare.ts';
import { sieKey } from '../src/server/retrieval/sie.ts';

type Ranker = 'baseline' | 'sie' | 'hybrid';
const args = process.argv.slice(2);
const flag = args.indexOf('--ranker');
const requested = flag === -1 ? undefined : args[flag + 1];
if (requested !== undefined && requested !== 'baseline' && requested !== 'sie' && requested !== 'hybrid') {
  console.error('Usage: npm run eval:retrieval -- [--ranker baseline|sie|hybrid]');
  process.exit(2);
}
if (requested && requested !== 'baseline' && !sieKey()) {
  console.error(`The ${requested} ranker needs SIE_API_KEY in the environment. Set it and run again, or use --ranker baseline.`);
  process.exit(1);
}
const rankers: Ranker[] = requested ? [requested] : sieKey() ? ['baseline', 'sie', 'hybrid'] : ['baseline'];

const cases = JSON.parse(readFileSync(resolve(import.meta.dirname, 'retrieval-eval-cases.json'), 'utf8')) as EvalCase[];
mkdirSync(resolve('.cache'), { recursive: true });

for (const ranker of rankers) {
  const output = resolve('.cache', `retrieval-eval-${ranker}.json`);
  // The fixed pools hold no code to embed, so the hybrid ranker is only scored on the labeled questions.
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

  const labeled = await evaluateFixture({ ranker });
  writeFileSync(output, `${JSON.stringify({ ...report, labeled }, null, 2)}\n`);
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
}

const readLabeled = (name: string) => {
  const path = resolve('.cache', `retrieval-eval-${name}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { labeled?: LabeledReport }).labeled : undefined;
};
const [baseline, sie, hybrid] = [readLabeled('baseline'), readLabeled('sie'), readLabeled('hybrid')];
const summary: RecallSummary = { lexical: baseline, rerank: sie, hybrid };
process.stdout.write(`\n${formatRecallSummary(summary)}\n`);
if (hybridFallsBehind(summary)) {
  console.error('Hybrid search found fewer required spans than reranking alone.');
  process.exitCode = 1;
}
if (baseline && sie) {
  const comparison = compareLabeled(baseline, sie);
  const target = resolve('.cache', 'retrieval-compare.json');
  writeFileSync(target, `${JSON.stringify(comparison, null, 2)}\n`);
  process.stdout.write(`\n${formatComparison(comparison)}\nWrote ${target}\n`);
}
