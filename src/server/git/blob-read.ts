import { assertRequiredRepositoryFence } from '../access/index.ts';
import { commitPattern } from './run-git.ts';
import { spawnScopedGitRead } from './scoped-read-process.ts';

export const maxBlobBytes = 1024 * 1024;

export interface RevisionBlob {
  path: string;
  /** Present when the blob was read and is valid UTF-8 text within the size limit. */
  text?: string;
  /** Why the blob could not be read as text. `fetch-limit` means its contents were not fetched within the merge limits. */
  skipped?: 'missing' | 'too-large' | 'binary' | 'fetch-limit';
}

// Keep each consumer's existing native output and time ceilings.
const batchLimits = {
  indexing: { maxBatchBytes: 128 * 1024 * 1024, timeoutMs: 120_000 },
  workspace: { maxBatchBytes: 256 * 1024 * 1024, timeoutMs: 60_000 },
} as const;

type BlobRequest = Readonly<{ path: string; id: string }>;

export function requireBlobIds(files: readonly BlobRequest[]): void {
  if (files.some(({ id }) => typeof id !== 'string' || (id.length !== 40 && id.length !== 64) || !commitPattern.test(id))) {
    throw new Error('Blob reads require full lowercase Git object IDs.');
  }
}

export async function readGitBlobBatch(repository: string, files: readonly BlobRequest[], profile: 'indexing' | 'workspace' = 'indexing'): Promise<RevisionBlob[]> {
  if (files.length === 0) return [];
  requireBlobIds(files);
  const { maxBatchBytes, timeoutMs } = batchLimits[profile];
  const {child,wait,stop}=await spawnScopedGitRead(repository,['cat-file','--batch'],{timeoutMs});
  const chunks:Buffer[]=[];
  let diagnostic = false, bytes=0, diagnosticBytes=0,overflow=false;
  // Preserve ordinary batches but bound the stream if a single local object is
  // unexpectedly huge. Do not publish a truncated/incomplete parse.
  child.stdout.on('data',(chunk:Buffer)=>{
    if(overflow)return;
    bytes+=chunk.length;
    if(bytes>maxBatchBytes){overflow=true;stop();return;}
    chunks.push(chunk);
  });
  child.stderr.on('data',(chunk:Buffer)=>{
    if(!chunk.length)return;
    diagnostic=true;
    // The workspace reader previously bounded diagnostic bytes as well as stdout.
    if(profile==='workspace'&&!overflow){
      diagnosticBytes+=chunk.length;
      if(diagnosticBytes>maxBatchBytes){overflow=true;stop();}
    }
  });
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
