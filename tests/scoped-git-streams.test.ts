import { equal,deepEqual,ok,rejects } from 'node:assert/strict';
import { test,type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createSourceRepository } from './support/blobless-repo.ts';
import { withRepositoryFence } from '../src/server/repositories/operation-scope.ts';
import { publicGitConfig } from '../src/server/git/public-fetch-policy.ts';
import { streamTreePaths } from '../src/server/git/stream-paths.ts';
import { readRevisionBlobs,readBlobsById } from '../src/server/indexing/revision-files.ts';
import { searchRevision } from '../src/server/indexing/dependent-search.ts';
import { spawnScopedGitRead } from '../src/server/git/scoped-read-process.ts';

function checkout(t:TestContext){
  // Entirely synthetic Git content. The populated local bare directory is sealed
  // as the same generated public checkout config used by imports; no network.
  const root=mkdtempSync(join(tmpdir(),'repo-master-fenced-streams-'));
  const source=createSourceRepository(),rogue=createSourceRepository();
  const commit=source.commit({'src/visible.ts':"import { a } from './module';\nexport const visible = a;\n",'src/module.ts':'export const a = 1;\n','docs/private.txt':'different extension marker\n'},'Synthetic expected revision');
  rogue.commit({'hidden.ts':'const neverFromThisRepository = true;\n'},'Synthetic alternate');
  const artifact=randomUUID(),path=join(root,'.public-imports',artifact,'acme','widgets.git');
  mkdirSync(join(path,'..'),{recursive:true});
  execFileSync('/usr/bin/git',['clone','--bare','--no-hardlinks','--',source.dir,path],{encoding:'utf8',stdio:'pipe'});
  const remote='https://github.com/acme/widgets.git';
  writeFileSync(join(path,'config'),publicGitConfig(remote,0,false),{mode:0o600});
  t.after(()=>{source.remove();rogue.remove();rmSync(root,{recursive:true,force:true});});
  let valid=true;
  const controller=new AbortController();
  const scope={repository:'acme/widgets',dataKey:'artifact:'+artifact,signal:controller.signal,assert(){if(!valid)throw new Error('Fixture grant lost');}};
  return {root,path,source,rogue,commit,scope,controller,lose:()=>valid=false};
}
test('scoped tree, batch and grep use only sealed offline object namespace despite ambient Git overrides',async t=>{
  const f=checkout(t);
  const changes:Record<string,string>={
    GIT_DIR:join(f.rogue.dir,'.git'),GIT_OBJECT_DIRECTORY:join(f.rogue.dir,'.git/objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES:join(f.rogue.dir,'.git/objects'),
    GIT_CONFIG_GLOBAL:join(f.root,'ambient-config'),
  };
  writeFileSync(changes.GIT_CONFIG_GLOBAL,'[core]\n repositoryFormatVersion = 100\n');
  const before=Object.fromEntries(Object.keys(changes).map(k=>[k,process.env[k]]));
  Object.assign(process.env,changes);
  try{
    await withRepositoryFence(f.scope,async()=>{
      deepEqual((await streamTreePaths(f.path,f.commit,{limit:10,timeoutMs:5000})).paths,['docs/private.txt','src/module.ts','src/visible.ts']);
      const read=await readRevisionBlobs(f.path,f.commit,['src/module.ts']);
      equal(read[0].text,'export const a = 1;\n');
      const oid=execFileSync('/usr/bin/git',['--git-dir='+f.path,'rev-parse',f.commit+':src/module.ts'],{env:{PATH:'/usr/bin:/bin',LANG:'C',HOME:'/dev/null'},encoding:'utf8'}).trim();
      equal((await readBlobsById(f.path,[{path:'src/module.ts',id:oid}]))[0].text,'export const a = 1;\n');
      const outcome=await searchRevision(f.path,f.commit,[{patterns:['module'],extensions:['.ts']}]);
      deepEqual([...outcome.paths],['src/visible.ts']);equal(outcome.notDownloaded,0);
    });
  }finally{for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;}
});
test('direct stream and grep reject mismatched artifact or changed config rather than fallback to unrelated data',async t=>{
  const f=checkout(t),wrong=join(f.root,'.public-imports',randomUUID(),'acme','widgets.git');
  await rejects(withRepositoryFence(f.scope,()=>streamTreePaths(wrong,f.commit,{limit:5,timeoutMs:1000})),/does not match/);
  writeFileSync(join(f.path,'config'),publicGitConfig('https://github.com/acme/widgets.git',0,false)+'[include]\n path=/dev/null\n');
  await rejects(withRepositoryFence(f.scope,()=>streamTreePaths(f.path,f.commit,{limit:5,timeoutMs:1000})),/could not be verified/);
  await rejects(withRepositoryFence(f.scope,()=>searchRevision(f.path,f.commit,[{patterns:['module'],extensions:['.ts']} ])),/could not be verified/);
});
test('already-running child aborts and drains, never publishes stale scope',async t=>{
  const f=checkout(t);
  await withRepositoryFence(f.scope,async()=>{
    const proc=await spawnScopedGitRead(f.path,['cat-file','--batch'],{timeoutMs:10_000});
    f.controller.abort(new Error('Synthetic abort'));
    await rejects(proc.wait,/Synthetic abort/);
    ok(proc.child.exitCode!==null||proc.child.signalCode!==null,'child must exit before error surfaces');
  });
});
test('loss after child has produced data rejects output after complete recheck',async t=>{
  const f=checkout(t);
  await withRepositoryFence(f.scope,async()=>{
    const proc=await spawnScopedGitRead(f.path,['ls-tree','-r','--name-only',f.commit],{timeoutMs:10_000});
    proc.child.stdout.once('data',()=>f.lose());proc.child.stdout.resume();proc.child.stderr.resume();proc.child.stdin.end();
    await rejects(proc.wait,/Fixture grant lost/);
  });
});
