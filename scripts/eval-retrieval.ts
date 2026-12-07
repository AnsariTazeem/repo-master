// Runs the fixed retrieval questions over the fixed candidate pools and writes recall@3 and latency to .cache/.
// Both rankers also score the labeled merge questions over the same candidate pool; when both reports exist
// they are joined into .cache/retrieval-compare.json.
// Usage: npm run eval:retrieval -- [--ranker baseline|sie]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateRanker, type EvalCase } from '../src/server/retrieval/evaluate.ts';
import { evaluateFixture } from './eval-retrieval-fixture.ts';
import { compareLabeled, formatComparison, type LabeledReport } from '../src/server/retrieval/compare.ts';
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
mkdirSync(resolve('.cache'), { recursive: true });
const output = resolve('.cache', `retrieval-eval-${ranker}.json`);
process.stdout.write(
  `${ranker}: recall@3 ${report.found}/${report.required} = ${report.recallAt3.toFixed(3)}, median latency ${report.medianLatencyMs} ms\n`,
);
const failed = report.questions.filter((item) => item.status !== 'ok');
if (failed.length) {
  console.error(`${failed.length} question(s) fell back to the baseline order: ${failed[0].reason}`);
  process.exitCode = 1;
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

const readLabeled = (name: string) => {
  const path = resolve('.cache', `retrieval-eval-${name}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { labeled?: LabeledReport }).labeled : undefined;
};
const [baseline, sie] = [readLabeled('baseline'), readLabeled('sie')];
if (baseline && sie) {
  const comparison = compareLabeled(baseline, sie);
  const target = resolve('.cache', 'retrieval-compare.json');
  writeFileSync(target, `${JSON.stringify(comparison, null, 2)}\n`);
  process.stdout.write(`\n${formatComparison(comparison)}\nWrote ${target}\n`);
}
