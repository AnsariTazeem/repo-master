import { spawnScopedGitRead } from '../git/index.ts';
import { assertRequiredRepositoryFence } from '../access/index.ts';
import { commitPattern, missingBlobIds, requireCommit, runGit, streamTreePaths, treeBlobs } from '../git/index.ts';
import { isSourcePath, sourceExtensions } from './source-paths.ts';

export const maxBlobBytes = 1024 * 1024;

export { isSourcePath, sourceExtensions };

/** Most files and longest time spent listing one revision's tree. */
const listingLimits = { limit: 2_000_000, timeoutMs: 120_000 };

/** Lists the entire revision tree, or fails rather than returning a prefix as a complete inventory.
 * An internal caller may use a smaller budget; the normal ceiling is unchanged.
 */
export async function listRevisionFiles(repository: string, commit: string, limits = listingLimits): Promise<string[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  if (!Number.isSafeInteger(limits.limit) || limits.limit < 1 || !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1)
    throw new Error('Invalid revision file listing budget.');
  await requireCommit(repository, commit);
  const listing = await streamTreePaths(repository, commit, {
    limit: Math.min(listingLimits.limit, limits.limit), timeoutMs: Math.min(listingLimits.timeoutMs, limits.timeoutMs),
  });
  if (listing.stoppedBy === 'files') throw new Error('The revision file inventory exceeded its file limit.');
  if (listing.stoppedBy === 'time') throw new Error('The revision file inventory exceeded its time limit.');
  return listing.paths;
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
  const matched = paths.filter((path) => ids.has(path)).map((path) => ({ path, id: ids.get(path)! }));
  requireBlobIds(matched);
  const absent = await missingBlobIds(repository, commit);
  const readable = matched.filter(({ id }) => !absent.has(id));
  // The tree lookup already proves exactly which object belongs to each path.
  // Submit only those object IDs to Git's line-delimited batch protocol.
  const read = new Map((await readBlobBatch(repository, readable)).map((blob) => [blob.path, blob]));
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
  return readBlobBatch(repository, files);
}

type BlobRequest = Readonly<{ path: string; id: string }>;

function requireBlobIds(files: readonly BlobRequest[]): void {
  if (files.some(({ id }) => typeof id !== 'string' || (id.length !== 40 && id.length !== 64) || !commitPattern.test(id))) {
    throw new Error('Blob reads require full lowercase Git object IDs.');
  }
}

async function readBlobBatch(repository: string, files: readonly BlobRequest[]): Promise<RevisionBlob[]> {
  if (files.length === 0) return [];
  requireBlobIds(files);
  const {child,wait,stop}=await spawnScopedGitRead(repository,['cat-file','--batch'],{timeoutMs:120_000});
  const chunks:Buffer[]=[];
  let diagnostic = false, bytes=0,overflow=false;
  // Preserve ordinary batches but bound the stream if a single local object is
  // unexpectedly huge. Do not publish a truncated/incomplete parse.
  const maxBatchBytes=128*1024*1024;
  child.stdout.on('data',(chunk:Buffer)=>{
    if(overflow)return;
    bytes+=chunk.length;
    if(bytes>maxBatchBytes){overflow=true;stop();return;}
    chunks.push(chunk);
  });
  child.stderr.on('data',(chunk:Buffer)=>{if(chunk.length)diagnostic=true;});
  child.stdin.on('error',()=>{});
  child.stdin.end(files.map(({ id }) => id+'\n').join(''));
  const code=await wait;
  if(overflow)throw new Error('Git revision batch exceeded its byte limit.');
  if(code!==0||diagnostic)throw new Error('Git could not read revision files.');
  const blobs = decodeRevisionBlobBatch(Buffer.concat(chunks), files);
  // The complete validation may itself take time on a large bounded batch.
  assertRequiredRepositoryFence();
  return blobs;
}

/** Decode one exact ordered object response per request, or reject the entire batch.
 * No file contents are returned to callers until every frame has been validated.
 */
export function decodeRevisionBlobBatch(output: Buffer, files: readonly BlobRequest[]): RevisionBlob[] {
  requireBlobIds(files);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const blobs: RevisionBlob[] = [];
  const invalid = () => new Error('Git returned an invalid blob stream.');
  let offset = 0;
  const maxSizeDigits = String(Number.MAX_SAFE_INTEGER).length;
  for (const { path, id } of files) {
    // A header is the expected OID plus a missing marker or a bounded decimal size.
    // Do not scan an arbitrarily long malformed header before refusing it.
    const headerLimit = id.length + 6 + maxSizeDigits;
    const relativeEnd = output.subarray(offset, offset + headerLimit + 1).indexOf(0x0a);
    if (relativeEnd < 0) throw invalid();
    const end = offset + relativeEnd;
    const header = output.toString('latin1', offset, end);
    offset = end + 1;
    if (header === `${id} missing`) {
      blobs.push({ path, skipped: 'missing' });
      continue;
    }
    const prefix = `${id} blob `;
    if (!header.startsWith(prefix)) throw invalid();
    const sizeText = header.slice(prefix.length);
    if (!/^(?:0|[1-9][0-9]*)$/.test(sizeText)) throw invalid();
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || String(size) !== sizeText ||
      size > output.length - offset - 1 || output[offset + size] !== 0x0a) throw invalid();
    const body = output.subarray(offset, offset + size);
    offset += size + 1;
    if (size > maxBlobBytes) blobs.push({ path, skipped: 'too-large' });
    else {
      try {
        blobs.push({ path, text: decoder.decode(body) });
      } catch {
        blobs.push({ path, skipped: 'binary' });
      }
    }
  }
  if (offset !== output.length) throw invalid();
  return blobs;
}
