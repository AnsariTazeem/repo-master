import { spawn } from 'node:child_process';
import { assertRequiredRepositoryFence, currentRepositoryFence } from '../repositories/operation-scope.ts';
import { killGraceMs, prepareScopedGitRead } from './run-git.ts';

/** Launch an already fenced read, drain its process before returning and discard stale output.
 * The local fixture/non-production caller follows the same termination and post-read checks.
 */
export async function spawnScopedGitRead(
  repository:string,args:string[],
  {literalPathspecs=true,timeoutMs}:{literalPathspecs?:boolean;timeoutMs?:number}={},
) {
  const prepared=await prepareScopedGitRead(repository,args,{literalPathspecs});
  assertRequiredRepositoryFence();
  prepared.signal?.throwIfAborted();
  // Bound the complete child group for verified Linux operations, including a
  // descendant which inherited the child's pipes. No shell commands are built.
  const grouped=process.platform==='linux'&&!!currentRepositoryFence();
  const child=spawn(prepared.command,prepared.args,{env:prepared.env,stdio:['pipe','pipe','pipe'],detached:grouped});
  let escalation:ReturnType<typeof setTimeout>|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  child.stdin.on('error',()=>{});
  let stopped=false,timedOut=false,closed=false;
  const kill=(signal:NodeJS.Signals)=>{
    try{
      if(grouped&&child.pid)process.kill(-child.pid,signal);
      else child.kill(signal);
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
  };
  const stop=()=>{
    if(stopped||closed)return;
    stopped=true;kill('SIGTERM');
    escalation=setTimeout(()=>kill('SIGKILL'),killGraceMs);
  };
  const abort=()=>stop();
  const clean=()=>{
    clearTimeout(timer);clearTimeout(escalation);
    prepared.signal?.removeEventListener('abort',abort);
  };
  const wait=new Promise<number|null>((resolve,reject)=>{
    child.once('error',error=>{closed=true;clean();reject(error);});
    child.once('close',async code=>{
      closed=true;clean();
      try{
        assertRequiredRepositoryFence();prepared.signal?.throwIfAborted();
        if(grouped)await prepareScopedGitRead(repository,args,{literalPathspecs});
        assertRequiredRepositoryFence();prepared.signal?.throwIfAborted();
        if(timedOut)throw new Error('Git read timed out.');
        resolve(code);
      }catch(error){reject(error);}
    });
  });
  // The process error handler is registered before exposing wait; suppress an
  // orphan unhandled rejection if spawning fails during caller listener setup.
  void wait.catch(()=>{});
  prepared.signal?.addEventListener('abort',abort,{once:true});
  if(prepared.signal?.aborted)abort();
  if(timeoutMs!==undefined)timer=setTimeout(()=>{timedOut=true;stop();},timeoutMs);
  return {child,wait,stop};
}
