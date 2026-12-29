import { commitPattern } from './run-git.ts';
import { spawnScopedGitRead } from './scoped-read-process.ts';

export interface PathStreamOptions {
  /** Directory to list below; the whole tree when empty. */
  directory?: string;
  /** Entries to pass over before collecting. */
  skip?: number;
  /** Most paths to collect. */
  limit: number;
  /** Longest time to read, in milliseconds. */
  timeoutMs: number;
}

export interface PathStream {
  paths: string[];
  /** Why reading stopped before the end of the tree. */
  stoppedBy?: 'files' | 'time';
}

/**
 * Reads the file paths of a commit's tree as Git produces them, without holding the whole listing in memory.
 * Reading stops, and the Git process is ended, at the file limit or the time limit.
 */
export async function streamTreePaths(repository: string, revision: string, { directory = '', skip = 0, limit, timeoutMs }: PathStreamOptions): Promise<PathStream> {
  if (!commitPattern.test(revision)) throw new Error('Revision must be a full lowercase Git commit ID');
  const args = ['ls-tree', '-r', '--name-only', '--full-tree', '-z', revision];
  if (directory) args.push('--', directory+'/');
  const {child,wait,stop:terminate}=await spawnScopedGitRead(repository,args);
  child.stdin.end();
  const paths:string[]=[];
  let seen=0, rest='', failure='';
  let stoppedBy:PathStream['stoppedBy'];
  const stop=(reason:'files'|'time')=>{stoppedBy??=reason;terminate();};
  const timer=setTimeout(()=>stop('time'),timeoutMs);
  child.once('close',()=>clearTimeout(timer));
  const accept=(path:string)=>{
    if(stoppedBy)return;
    if(seen++<skip)return;
    if(paths.length>=limit)return stop('files');
    paths.push(path);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',(chunk:string)=>{
    if(stoppedBy)return;
    const parts=(rest+chunk).split('\0');rest=parts.pop()??'';
    for(const part of parts)accept(part);
  });
  child.stderr.on('data',(chunk:Buffer)=>{if(failure.length<65536)failure+=chunk.toString('utf8').slice(0,65536-failure.length);});
  try{
    const code=await wait;
    if(!stoppedBy&&code!==0)throw new Error('Git could not list the tree: '+(failure.trim()||'exit '+code));
    // A successful -z listing still has to end at a complete NUL-delimited path.
    if(!stoppedBy&&rest)throw new Error('Git returned an incomplete tree path frame.');
    return {paths,...(stoppedBy?{stoppedBy}:{})};
  }finally{clearTimeout(timer);}
}
