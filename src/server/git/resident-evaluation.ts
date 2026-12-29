// The developer evaluation runs in its own command process. Do not turn a
// missing pinned fixture into an implicit network operation or cache mutation.
import { AsyncLocalStorage } from 'node:async_hooks';
import { residentEvaluationGitEnvironment } from '../config/index.ts';

const evaluation = new AsyncLocalStorage<{ env: NodeJS.ProcessEnv; denied: boolean }>();
const reads = new Set(['cat-file', 'diff', 'diff-tree', 'grep', 'ls-tree', 'rev-list', 'rev-parse', 'merge-base', 'log']);

export async function withResidentGitEvaluation<T>(action: () => Promise<T>): Promise<T> {
  if (evaluation.getStore()) return action();
  return evaluation.run({ env: residentEvaluationGitEnvironment(), denied: false }, async () => {
    const result = await action();
    assertResidentGitEvaluation();
    return result;
  });
}

/** Some application readers deliberately recover from Git errors. Do not score such a run. */
export function assertResidentGitEvaluation(): void {
  if (evaluation.getStore()?.denied) throw new Error('Evaluation attempted to modify or fetch Git data. Populate the dedicated fixture cache first.');
}

export function requireOutsideResidentGitEvaluation(): void {
  const active = evaluation.getStore();
  if (active) {
    active.denied = true;
    assertResidentGitEvaluation();
  }
}

/** Only internal read operations, with every transport disabled, can run here. */
export function residentEvaluationGitRead(args: string[], network = false): NodeJS.ProcessEnv | undefined {
  const active = evaluation.getStore();
  if (!active) return undefined;
  if (network || !reads.has(args[0])) requireOutsideResidentGitEvaluation();
  assertResidentGitEvaluation();
  return { ...active.env };
}
