// Local lexical evaluation is the default. Hosted evaluation is an explicit, single-ranker choice.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baselineEvaluationEnvironment } from '../src/server/config/evaluation-command.ts';

const args = process.argv.slice(2);
const ranker = args.length === 0 ? 'baseline' : args.length === 2 && args[0] === '--ranker' ? args[1] : undefined;
if (ranker !== 'baseline' && ranker !== 'sie' && ranker !== 'hybrid') {
  console.error('Usage: npm run eval:retrieval -- [--ranker baseline|sie|hybrid]');
  process.exit(2);
}

if (ranker === 'baseline') {
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-local-eval-'));
  try {
    // Start a fresh Node process before loading any evaluation/provider modules. Clearing a key
    // after imports would not isolate other inherited configuration, Git helpers or proxy settings.
    const env = baselineEvaluationEnvironment(directory);
    const source = new URL('./eval-retrieval-run.ts', import.meta.url).href;
    const program = `import { runEvaluation } from ${JSON.stringify(source)}; await runEvaluation('baseline');`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env, stdio: 'inherit' });
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    try {
      process.exitCode = await new Promise<number>((done, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => done(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
      });
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
} else {
  const { sieKey } = await import('../src/server/retrieval/sie.ts');
  if (!sieKey()) {
    console.error(`The ${ranker} ranker needs SIE_API_KEY in the environment. Set it and run again, or use --ranker baseline.`);
    process.exit(1);
  }
  process.stdout.write(`Explicit hosted evaluation: ${ranker} (may consume provider credits).\n`);
  const { runEvaluation } = await import('./eval-retrieval-run.ts');
  await runEvaluation(ranker);
}
