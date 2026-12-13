import { adapterConfigured } from './languages/index.ts';

export const sourceExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
/** Paths whose symbols the indexer reads: TypeScript and JavaScript, and the languages with an adapter. */
export const isSourcePath = (path: string) => sourceExtensions.some((extension) => path.endsWith(extension)) || adapterConfigured(path) !== undefined;
