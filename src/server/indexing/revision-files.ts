import { spawnScopedGitRead } from '../git/scoped-read-process.ts';
import { commitPattern, missingBlobIds, requireCommit, runGit, streamTreePaths, treeBlobs } from '../git/index.ts';
import { isSourcePath, sourceExtensions } from './source-paths.ts';

export const maxBlobBytes = 1024 * 1024;

export { isSourcePath, sourceExtensions };

/** Most files and longest time spent listing one revision's tree. */
const listingLimits = { limit: 2_000_000, timeoutMs: 120_000 };

/** Lists the blob paths of a commit straight from Git objects, streamed so a very large tree is never buffered whole. */
export async function listRevisionFiles(repository: string, commit: string): Promise<string[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  await requireCommit(repository, commit);
  return (await streamTreePaths(repository, commit, listingLimits)).paths;
}

export interface RevisionBlob {
  path: string;
  /** Present when the blob was read and is valid UTF-8 text within the size limit. */
  text?: string;
  /** Why the blob could not be read as text. `fetch-limit` means its contents were not fetched within the merge limits. */
  skipped?: 'missing' | 'too-large' | 'binary' | 'fetch-limit';
}

/**
 * Reads blobs for paths at a commit with one `git cat-file --batch` process. Never touches a working tree.
 * Files whose contents are not stored locally are reported as `missing` without being read.
 */
export async function readRevisionBlobs(repository: string, commit: string, paths: string[]): Promise<RevisionBlob[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  if (paths.length === 0) return [];
  const ids = await treeBlobs(repository, commit, paths);
  const absent = await missingBlobIds(repository, commit);
  const readable = paths.filter((path) => ids.has(path) && !absent.has(ids.get(path)!));
  const read = new Map((await readBlobBatch(repository, readable.map((path) => `${commit}:${path}`), readable)).map((blob) => [blob.path, blob]));
  return paths.map((path) => read.get(path) ?? { path, skipped: 'missing' });
}

/** The size of each named blob that is stored locally; blobs that are absent are left out. */
export async function blobSizes(repository: string, ids: readonly string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += 5_000) {
    const batch = unique.slice(start, start + 5_000);
    const output = await runGit(repository, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: batch.map((id) => `${id}\n`).join(''), maxBuffer: 64 * 1024 * 1024 });
    for (const line of output.toString('utf8').split('\n')) {
      const [id, size] = line.split(' ');
      if (id && size !== undefined && /^\d+$/.test(size)) sizes.set(id, Number(size));
    }
  }
  return sizes;
}

/** Reads blobs by object ID in one batch, so the same contents are read once however many revisions hold them. */
export async function readBlobsById(repository: string, files: ReadonlyArray<{ path: string; id: string }>): Promise<RevisionBlob[]> {
  return readBlobBatch(repository, files.map((file) => file.id), files.map((file) => file.path));
}

async function readBlobBatch(repository: string, specs: string[], paths: string[]): Promise<RevisionBlob[]> {
  if (paths.length === 0) return [];
  const {child,wait,stop}=await spawnScopedGitRead(repository,['cat-file','--batch'],{timeoutMs:120_000});
  const chunks:Buffer[]=[];
  let failure='', bytes=0,overflow=false;
  // Preserve ordinary batches but bound the stream if a single local object is
  // unexpectedly huge. Do not publish a truncated/incomplete parse.
  const maxBatchBytes=128*1024*1024;
  child.stdout.on('data',(chunk:Buffer)=>{
    if(overflow)return;
    bytes+=chunk.length;
    if(bytes>maxBatchBytes){overflow=true;stop();return;}
    chunks.push(chunk);
  });
  child.stderr.on('data',(chunk:Buffer)=>{if(failure.length<65536)failure+=chunk.toString('utf8').slice(0,65536-failure.length);});
  child.stdin.on('error',()=>{});
  child.stdin.end(specs.map(spec=>spec+'\n').join(''));
  const code=await wait;
  if(overflow)throw new Error('Git revision batch exceeded its byte limit.');
  if(code!==0)throw new Error('Git could not read revision files: '+(failure.trim()||'exit '+code));

  const output = Buffer.concat(chunks);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const blobs: RevisionBlob[] = [];
  let offset = 0;
  for (const path of paths) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) throw new Error('Git returned an incomplete blob stream');
    const header = output.toString('utf8', offset, end).split(' ');
    offset = end + 1;
    if (header[1] === 'missing') {
      blobs.push({ path, skipped: 'missing' });
      continue;
    }
    const size = Number(header[2]);
    const body = output.subarray(offset, offset + size);
    offset += size + 1;
    if (header[1] !== 'blob') blobs.push({ path, skipped: 'missing' });
    else if (size > maxBlobBytes) blobs.push({ path, skipped: 'too-large' });
    else {
      try {
        blobs.push({ path, text: decoder.decode(body) });
      } catch {
        blobs.push({ path, skipped: 'binary' });
      }
    }
  }
  return blobs;
}
