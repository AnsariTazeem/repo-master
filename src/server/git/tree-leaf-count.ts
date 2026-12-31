import { commitPattern } from './run-git.ts';
import { spawnScopedGitRead } from './scoped-read-process.ts';

// Strict, bounded single-frame parser. A Git path is bytes first; only callers
// exposing names decode UTF-8. Counting leaves must not conflate raw filenames.
// Fail closed on an unreasonably large individual wire frame. Geometric
// growth plus one previous/path copy stays bounded independently of leaf count.
export const maxPathFrameBytes = 1024 * 1024;
function validPath(bytes: Buffer): boolean {
  if (!bytes.length) return false;
  let start = 0;
  for (let index = 0; index <= bytes.length; index += 1) {
    if (index !== bytes.length && bytes[index] !== 47) continue;
    const length = index - start;
    if (length === 0 ||
      (length === 1 && bytes[start] === 46) ||
      (length === 2 && bytes[start] === 46 && bytes[start + 1] === 46)) return false;
    start = index + 1;
  }
  return true;
}

/** A normal recursive Git tree listing is ordered by raw full path bytes
 * (directory names sort with their slash, as the descendant prefix does).
 * Check adjacent frames rather than keeping a whole inventory Set. An
 * intentional lookahead stop is distinct from a complete stream. */
export function rawTreePathFrames(accept: (path: Buffer) => boolean) {
  let fragment: Buffer | undefined, pending = 0, previous: Buffer | undefined, stopped = false;
  function append(bytes: Buffer): void {
    if (!bytes.length) return;
    const needed = pending + bytes.length;
    if (needed > maxPathFrameBytes) throw new Error('Git returned an oversized tree path frame.');
    // Geometric growth bounds memory even when the child splits a long name
    // into many tiny chunks. Retain no list of chunks or entire tree listing.
    if (!fragment || needed > fragment.length) {
      const grown = Buffer.allocUnsafe(Math.min(maxPathFrameBytes, Math.max(256, needed, (fragment?.length ?? 0)*2)));
      fragment?.copy(grown, 0, 0, pending);
      fragment = grown;
    }
    bytes.copy(fragment,pending);pending=needed;
  }
  function frame(tail: Buffer): boolean {
    let path: Buffer;
    if(pending){
      append(tail);path=Buffer.from(fragment!.subarray(0,pending));pending=0;
      if(fragment!.length>64*1024)fragment=undefined;
    }else{
      if(tail.length>maxPathFrameBytes)throw new Error('Git returned an oversized tree path frame.');
      path=Buffer.from(tail);
    }
    if (!validPath(path)) throw new Error('Git returned an invalid tree path frame.');
    if (previous && Buffer.compare(previous, path) >= 0)
      throw new Error('Git returned repeated or unordered tree paths.');
    previous = path;
    return accept(path);
  }
  function push(chunk: Buffer): boolean {
    if (stopped) return false;
    let start = 0;
    for (;;) {
      const separator = chunk.indexOf(0, start);
      if (separator < 0) { append(chunk.subarray(start)); return true; }
      if (!frame(chunk.subarray(start, separator))) { stopped = true; return false; }
      start = separator + 1;
    }
  }
  function finish(): void {
    if (stopped) throw new Error('Git tree path stream stopped before completion.');
    if (pending) throw new Error('Git returned an incomplete tree path frame.');
  }
  return { push, finish };
}

/**
 * Count raw leaves below an exact tree ID derived from an admitted commit.
 * This uses only tree metadata (regular files, symlinks, gitlinks). No source
 * blob hydration or materialized path inventory. A failed/incomplete stream
 * is an unavailable count, never zero or a successful prefix.
 */
export async function countTreeLeaves(repository:string,treeId:string,timeoutMs=30_000):Promise<number>{
  if(!commitPattern.test(treeId))throw new Error('Tree must be a full lowercase Git object ID.');
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>2_147_483_647)
    throw new Error('Invalid tree count time budget.');
  const {child,wait,stop:terminate}=await spawnScopedGitRead(repository,['ls-tree','-r','--name-only','-z',treeId]);
  child.stdin.end();
  let count=0,failure:unknown,diagnostics=false;
  function fail(error:unknown){
    if(failure!==undefined)return;
    failure=error;
    try{terminate();}catch(stopError){failure=stopError;}
  }
  const frames=rawTreePathFrames(()=>{
    if(!Number.isSafeInteger(++count))throw new Error('Git tree leaf count exceeded its exact range.');
    return true;
  });
  const timer=setTimeout(()=>fail(new Error('Git could not list the complete tree.')),timeoutMs);
  child.once('close',()=>clearTimeout(timer));
  child.stdout.on('data',(chunk:Buffer)=>{
    if(failure!==undefined)return;
    try{if(!frames.push(chunk))throw new Error('Git could not list the complete tree.');}
    catch(error){fail(error);}
  });
  child.stderr.on('data',(chunk:Buffer)=>{if(chunk.length)diagnostics=true;});
  try{
    const code=await wait;
    if(failure!==undefined)throw failure;
    if(diagnostics||code!==0)throw new Error('Git could not list the tree.');
    frames.finish();
    return count;
  }finally{clearTimeout(timer);}
}

/** Strict buffered read of ONE already-proven directory level. Preserve the
 * existing output/time budget exactly; any diagnostic invalidates even a
 * seemingly complete, validly framed exit-zero listing. No source blobs. */
export async function readTreeLevelListing(repository:string,object:string,maxBytes:number,timeoutMs:number):Promise<Buffer>{
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||
    !Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>2_147_483_647)
    throw new Error('Invalid tree listing budget.');
  const {child,wait,stop:terminate}=await spawnScopedGitRead(repository,['ls-tree','-z',object]);
  child.stdin.end();
  const chunks:Buffer[]=[];
  let bytes=0,failure:unknown;
  function fail(error:unknown){
    if(failure!==undefined)return;
    failure=error;
    try{terminate();}catch(stopError){failure=stopError;}
  }
  const timer=setTimeout(()=>fail(new Error('Git could not list the complete tree level.')),timeoutMs);
  child.once('close',()=>clearTimeout(timer));
  child.stdout.on('data',(chunk:Buffer)=>{
    if(failure!==undefined||!chunk.length)return;
    if(chunk.length>maxBytes-bytes){
      fail(new Error('Git tree level output exceeded its bound.'));return;
    }
    bytes+=chunk.length;chunks.push(chunk);
  });
  child.stderr.on('data',(chunk:Buffer)=>{
    if(chunk.length)fail(new Error('Git returned a tree level diagnostic.'));
  });
  try{
    const code=await wait;
    if(failure!==undefined)throw failure;
    if(code!==0)throw new Error('Git could not list the tree level.');
    return Buffer.concat(chunks,bytes);
  }finally{clearTimeout(timer);}
}
