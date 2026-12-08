import type { LanguageAdapter } from './adapter.ts';
import { goAdapter } from './go.ts';
import { javaAdapter } from './java.ts';
import { pythonAdapter } from './python.ts';
import { rustAdapter } from './rust.ts';
import { isGrammarLoaded, loadGrammar } from './runtime.ts';

export const adapters: readonly LanguageAdapter[] = [goAdapter, pythonAdapter, javaAdapter, rustAdapter];

const extensionOf = (path: string) => path.slice(path.lastIndexOf('.')).toLowerCase();

/** The adapter for a path, whether or not its grammar has been loaded. */
export const adapterConfigured = (path: string) => adapters.find((adapter) => adapter.extensions.includes(extensionOf(path)));

/** The adapter for a path once its grammar is loaded. */
export const adapterFor = (path: string) => {
  const adapter = adapterConfigured(path);
  return adapter && isGrammarLoaded(adapter.grammar) ? adapter : undefined;
};

export interface GrammarFailure {
  language: string;
  reason: string;
}

/** Loads the grammars the given paths need. Languages that fail to load are returned so they can be reported. */
export async function loadAdapters(paths: Iterable<string>): Promise<GrammarFailure[]> {
  const needed = new Set<LanguageAdapter>();
  for (const path of paths) {
    const adapter = adapterConfigured(path);
    if (adapter) needed.add(adapter);
  }
  const failures: GrammarFailure[] = [];
  await Promise.all(
    [...needed].map(async (adapter) => {
      try {
        await loadGrammar(adapter.grammar);
      } catch (error) {
        failures.push({ language: adapter.name, reason: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
  return failures;
}
