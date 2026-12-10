import { type GraphStore, fileNodeId, isSourcePath, listRevisionFiles, readRevisionBlobs } from '../indexing/index.ts';
import { chunkFile, symbolUnit } from './chunks.ts';
import { type EmbedSettings, embedItems } from './client.ts';
import type { EmbeddingStore } from './store.ts';
import type { EmbeddingProgress, EmbeddingUnit } from './types.ts';

const filesPerRead = 40;

export interface EmbedRevisionOptions {
  store: EmbeddingStore;
  graph: GraphStore;
  repositoryPath: string;
  repository: string;
  commit: string;
  settings: EmbedSettings;
  /** Most units kept for the repository across its revisions. */
  chunkCap: number;
  onProgress?: (progress: EmbeddingProgress) => void;
}

type Collected = EmbeddingUnit & { text: string };

/**
 * Embeds the indexed symbols and code chunks of one revision. Symbols come first so the cap keeps them over
 * plain chunks. Text whose hash already has a vector is not sent again, within this revision or any other.
 * The outcome is recorded as progress: `done` when every kept unit has a vector, `unavailable` when SIE failed.
 */
export async function embedRevision(options: EmbedRevisionOptions): Promise<EmbeddingProgress | undefined> {
  const { store, graph, repositoryPath, repository, commit, settings, chunkCap } = options;
  const key = { repository, commit };
  if (!graph.findSnapshot(key)) return undefined;
  const known = store.progress(repository, commit, settings.model);
  if (known?.status === 'done') return known;

  const report = (progress: EmbeddingProgress) => {
    store.setProgress(repository, commit, settings.model, progress);
    options.onProgress?.(progress);
    return progress;
  };

  const symbols: Collected[] = [];
  const chunks: Collected[] = [];
  const paths = (await listRevisionFiles(repositoryPath, commit)).filter(isSourcePath).sort();
  for (let start = 0; start < paths.length; start += filesPerRead) {
    const blobs = await readRevisionBlobs(repositoryPath, commit, paths.slice(start, start + filesPerRead));
    for (const blob of blobs) {
      if (blob.text === undefined) continue;
      if (!graph.readNode(key, fileNodeId(blob.path))) continue;
      const nodes = graph.readNodes(key, { path: blob.path, limit: 1000 }).filter((node) => node.kind !== 'file' && node.span);
      const lines = blob.text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      const base = { repository, commit, path: blob.path };
      for (const node of nodes) {
        const unit = symbolUnit(blob.path, lines, { id: node.id, name: node.name, startLine: node.span!.startLine, endLine: node.span!.endLine });
        if (unit) symbols.push({ ...base, ...unit });
      }
      for (const unit of chunkFile(blob.path, lines)) chunks.push({ ...base, ...unit });
    }
  }

  // A window that spans exactly a symbol adds nothing to it.
  const spans = new Set(symbols.map((unit) => `${unit.path}:${unit.startLine}:${unit.endLine}`));
  const room = Math.max(0, chunkCap - store.countUnits(repository, commit));
  const all = [...symbols, ...chunks.filter((unit) => !spans.has(`${unit.path}:${unit.startLine}:${unit.endLine}`))];
  const kept = all.slice(0, room);
  const capped = all.length > kept.length;
  store.replaceUnits(repository, commit, kept.map(({ text: _text, ...unit }) => unit));

  const outcome = await embedItems(
    store,
    'code',
    kept.map(({ hash, text }) => ({ hash, text })),
    settings,
    (done, total) => report({ status: 'running', done, total, ...(capped ? { capped } : {}) }),
  );
  const total = new Set(kept.map((unit) => unit.hash)).size;
  if (outcome.status === 'ok') return report({ status: 'done', done: total, total, ...(capped ? { capped } : {}) });
  return report({ status: 'unavailable', done: outcome.vectors.size, total, ...(capped ? { capped } : {}) });
}
