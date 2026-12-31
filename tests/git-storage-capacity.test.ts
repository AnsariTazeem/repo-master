import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundedPublicFetchCommand, runGit } from '../src/server/git/run-git.ts';
import { enableStorageCapacity, StorageCapacityError, storageGitPackFileBytes, storageGitReservationBytes } from '../src/server/capacity/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { createViewService } from '../src/server/views/index.ts';
import type { RepositoryRecord, MergeRecord } from '../src/server/repositories/index.ts';
import type { SummaryService } from '../src/server/summary/index.ts';
import { handleWorkerAccessError } from '../src/server/jobs/job-fence.ts';
import type { ImportJob, Store } from '../src/server/store/index.ts';

const identity = { hostId:'a'.repeat(64), bootId:'11111111-1111-4111-8111-111111111111' };
const GiB = 1024n**3n;
const sample = (device:string,free:bigint) => ({
  device, freeBytes:free, totalBytes:20n*GiB, freeInodes:100_000n, totalInodes:200_000n,
});

test('public fetch plan hard-bounds individual files and forces pack transfer without a shell', () => {
  const plan=boundedPublicFetchCommand({command:'/usr/bin/git',args:['--git-dir=/fixture','fetch','origin'],env:{PATH:'/usr/bin:/bin'}});
  assert.equal(plan.command,'/usr/bin/prlimit');
  assert.deepEqual(plan.args,[
    '--fsize='+storageGitPackFileBytes+':'+storageGitPackFileBytes,'--','/usr/bin/git',
    '-c','fetch.unpackLimit=1','-c','transfer.unpackLimit=1','--git-dir=/fixture','fetch','origin',
  ]);
  assert.equal(storageGitReservationBytes,208*1024*1024);
  assert.throws(()=>boundedPublicFetchCommand({command:'git',args:[],env:{}}),/Unexpected/);
});

test('low Git reserve refuses a public fetch before dispatch or durable reservation', async () => {
  const store=openStore(':memory:',[]);
  let gitFree=10n*GiB;
  const disable=enableStorageCapacity({store,databasePath:'/fixture/db',gitRoot:'/fixture/git',identity,
    probe:path=>path.endsWith('/git')?sample('dev:2',gitFree):sample('dev:1',10n*GiB)});
  try {
    gitFree=1n;
    await assert.rejects(runGit('/fixture/nonexistent',['fetch','origin'],{publicNetwork:true}),StorageCapacityError);
    assert.deepEqual(store.getStorageCapacity('dev:2'),{bytes:0n,inodes:0n});
  } finally { disable();store.close(); }
});

test('actual local synthetic child loses headroom mid-fetch; owned process group stops and reservation drains', {skip:process.platform!=='linux'}, async () => {
  const root=mkdtempSync(join(tmpdir(),'repo-master-capacity-child-'));
  const marker=join(root,'child.pid');
  const exe=join(root,'git');
  writeFileSync(exe,'#!/bin/bash\n/bin/sleep 30 &\nprintf "%s\n" "$!" > "$(dirname "$0")/child.pid"\nwait\n',{mode:0o700});
  const oldPath=process.env.PATH;
  process.env.PATH=root+':/usr/bin:/bin';
  const store=openStore(':memory:',[]);
  const disable=enableStorageCapacity({store,databasePath:join(root,'db'),gitRoot:join(root,'root'),identity,
    probe:path=>path.endsWith('/root')?sample('dev:2',existsSync(marker)?1n:10n*GiB):sample('dev:1',10n*GiB)});
  try {
    const start=Date.now();
    await assert.rejects(runGit(root,['fetch','origin'],{network:{remote:join(root,'local-fixture-remote')},timeout:20_000}),StorageCapacityError);
    assert.ok(Date.now()-start < 8_000,'capacity watchdog did not terminate promptly');
    assert.ok(existsSync(marker),'fixture child should have started before pressure changed');
    const pid=Number(readFileSync(marker,'utf8').trim());
    assert.ok(Number.isSafeInteger(pid)&&pid>0);
    // A dead process may briefly remain a zombie until its parent/reaper runs.
    let state='gone';
    try { state=readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1)!.split(' ')[0]; }
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    assert.ok(state==='gone'||state==='Z','fixture descendant remained live after drain');
    assert.deepEqual(store.getStorageCapacity('dev:2'),{bytes:0n,inodes:0n});
  } finally {
    disable();store.close();
    if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath;
    rmSync(root,{recursive:true,force:true});
  }
});

test('capacity-paused job returns its exact lease at minimum retry without a failure attempt', () => {
  const job: ImportJob = { id: 3, token: 'fixture-claim', owner: 'owner', name: 'repo', repositoryId: 9,
    kind: 'import', claimedAt: 1_000, trackedBranch: 'main', branch: 'main', limit: 10, mode: 'refresh', attempt: 1, maxAttempts: 3 };
  let returned:{id:number;token:string;at:number}|undefined;
  const store={releaseJob:(j:typeof job,when:number)=>{returned={id:j.id,token:j.token,at:when};return true;}} as unknown as Store;
  assert.equal(handleWorkerAccessError(new StorageCapacityError(),store,undefined,job,()=>1_000),true);
  assert.deepEqual(returned,{id:3,token:'fixture-claim',at:61_000});
});

test('foreground view remains honest computed evidence when cache cannot grow; worker warm defers and model stays unused',async()=>{
  const merge:MergeRecord={number:7,url:'https://example.test/7',before:'b'.repeat(40),landed:'c'.repeat(40)};
  const repository:RepositoryRecord={owner:'acme',name:'app',defaultBranch:'main',merges:[merge]};
  let modelCalls=0;
  const summaries={peek:()=>undefined,cacheKey:()=> 'key',summarize:async()=>{modelCalls++;return {state:'fallback',reason:'unavailable',message:'fixture'};}} as unknown as SummaryService;
  const views=createViewService({
    cache:{get:()=>undefined,put:()=>{throw new StorageCapacityError();},bytes:()=>0,removeRepository:()=>{}},
    summaries,awaitingIndex:()=>undefined,
    compute:async()=>({
      files:{repository:'acme/app',merge:7,comparison:{before:merge.before,landed:merge.landed},state:'available' as const,files:[]},
      overview:{state:'available'},impact:{state:'available'},
    }),
  });
  const result=await views.view(repository,merge);
  assert.equal(result.view.state,'available');
  assert.equal(result.view.summary.state,'fallback');
  assert.equal(result.pinned,false);
  assert.equal(modelCalls,0);
  await assert.rejects(views.warm(repository,merge),StorageCapacityError);
  assert.equal(modelCalls,0);
});
