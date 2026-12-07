// Runs the fixed retrieval questions over the fixed candidate pools and writes recall@3 and latency to .cache/.
// The baseline run also scores the labeled merge questions and writes .cache/retrieval-eval.json.
// Usage: npm run eval:retrieval -- [--ranker baseline|sie]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateRanker, type EvalCase } from '../src/server/retrieval/evaluate.ts';
import { evaluateFixture } from './eval-retrieval-fixture.ts';
import { sieKey } from '../src/server/retrieval/sie.ts';

const args = process.argv.slice(2);
const flag = args.indexOf('--ranker');
const ranker = flag === -1 ? 'baseline' : args[flag + 1];
if (ranker !== 'baseline' && ranker !== 'sie') {
  console.error('Usage: npm run eval:retrieval -- [--ranker baseline|sie]');
  process.exit(2);
}
if (ranker === 'sie' && !sieKey()) {
  console.error('The sie ranker needs SIE_API_KEY in the environment. Set it and run again, or use --ranker baseline.');
  process.exit(1);
}

const cases = JSON.parse(readFileSync(resolve(import.meta.dirname, 'retrieval-eval-cases.json'), 'utf8')) as EvalCase[];
const report = await evaluateRanker(cases, ranker);
const output = resolve('.cache', `retrieval-eval-${ranker}.json`);
mkdirSync(resolve('.cache'), { recursive: true });
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(
  `${ranker}: recall@3 ${report.found}/${report.required} = ${report.recallAt3.toFixed(3)}, median latency ${report.medianLatencyMs} ms\nWrote ${output}\n`,
);
const failed = report.questions.filter((item) => item.status !== 'ok');
if (failed.length) {
  console.error(`${failed.length} question(s) fell back to the baseline order: ${failed[0].reason}`);
  process.exitCode = 1;
}

if (ranker === 'baseline') await evaluateFixture();
