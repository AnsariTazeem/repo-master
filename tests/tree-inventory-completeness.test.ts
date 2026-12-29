import { deepStrictEqual, strictEqual, rejects, ok } from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { streamTreePaths } from '../src/server/git/index.ts';
import { buildRevisionSnapshot, listRevisionFiles } from '../src/server/indexing/index.ts';
import { embedRevision } from '../src/server/embeddings/index.ts';
import { defaultWorkspaceBudget } from '../src/server/packages/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const files = {
  'pkg/a.ts':'export const a=1;\n',
  'pkg/b.ts':'export const b=2;\n',
  'pkg/c.ts':'export const c=3;\n',
};

// A real, tiny pinned revision, with all source objects resident and no upstream remote.
function fixture(t: TestContext) {
  const repo=createMergeRepo(t,files);
  return {repo,commit:repo.commits[0],path:join(repo.root,'acme','app.git')};
}

/** Deterministically stop a NUL-framed local Git stream by emitting known paths and sleeping.
 * Other Git commands still use native system Git. No upstream command or data is involved.
 */
function controlledStream(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'tree-stream-control-'));
  const file=join(dir,'git');
  writeFileSync(file,`#!/bin/sh
case " $* " in
  *" ls-tree -r --name-only --full-tree -z "*)
    case "$REPO_MASTER_TEST_TREE_RESPONSE" in
      short) printf 'pkg/a.ts\\000'; exec /bin/sleep 8 ;;
      lookahead) printf 'pkg/a.ts\\000pkg/b.ts\\000pkg/c.ts\\000'; exec /bin/sleep 8 ;;
      unterminated) printf 'pkg/a.ts\\000pkg/b.ts'; exit 0 ;;
    esac ;;
esac
exec /usr/bin/git "$@"
`);
  chmodSync(file,0o700);
  const savedPath=process.env.PATH, savedMode=process.env.REPO_MASTER_TEST_TREE_RESPONSE;
  process.env.PATH=dir+(savedPath ? delimiter+savedPath : '');
  t.after(()=>{
    if(savedPath===undefined)delete process.env.PATH;else process.env.PATH=savedPath;
    if(savedMode===undefined)delete process.env.REPO_MASTER_TEST_TREE_RESPONSE;else process.env.REPO_MASTER_TEST_TREE_RESPONSE=savedMode;
    rmSync(dir,{recursive:true,force:true});
  });
  return (mode:'short'|'lookahead'|'unterminated'|'native')=>{process.env.REPO_MASTER_TEST_TREE_RESPONSE=mode;};
}

test('the exact file ceiling is complete, but a capped prefix cannot become a full revision inventory',async t=>{
  const {commit,path}=fixture(t);
  deepStrictEqual(await streamTreePaths(path,commit,{limit:2,timeoutMs:5000}),
    {paths:['pkg/a.ts','pkg/b.ts'],stoppedBy:'files'});
  deepStrictEqual(await streamTreePaths(path,commit,{limit:3,timeoutMs:5000}),{paths:Object.keys(files)});
  deepStrictEqual(await listRevisionFiles(path,commit,{limit:3,timeoutMs:5000}),Object.keys(files));
  await rejects(listRevisionFiles(path,commit,{limit:2,timeoutMs:5000}),/inventory exceeded its file limit/);
});

test('a known timeout prefix is explicitly incomplete and a successful final frame needs its NUL',async t=>{
  const {commit,path}=fixture(t),mode=controlledStream(t);
  mode('short');
  const partial=await streamTreePaths(path,commit,{limit:10,timeoutMs:300});
  strictEqual(partial.stoppedBy,'time');
  ok(partial.paths.length<=1);
  await rejects(listRevisionFiles(path,commit,{limit:10,timeoutMs:300}),/inventory exceeded its time limit/);
  mode('unterminated');
  await rejects(streamTreePaths(path,commit,{limit:10,timeoutMs:5000}),/incomplete tree path frame/);
  await rejects(listRevisionFiles(path,commit),/incomplete tree path frame/);
});

test('package pages expose a terminal page only at EOF; an incomplete prefix is an ordinary unavailable error',async t=>{
  const {repo,commit}=fixture(t),mode=controlledStream(t);
  const app=createApp({gitRoot:repo.root,catalog:[repo.repository([])],mapNodeCap:10,
    workspaceBudget:{...defaultWorkspaceBudget,timeMs:1000}});
  t.after(()=>app.close());
  const url=(offset=0)=>`/api/repositories/acme/app/map/files?revision=${commit}&package=pkg&limit=2&offset=${offset}`;
  mode('native');
  const initial=await app.inject(url());
  strictEqual(initial.statusCode,200);
  deepStrictEqual(initial.json(),{repository:'acme/app',revision:commit,package:'pkg',files:['pkg/a.ts','pkg/b.ts'],offset:0,nextOffset:2});
  const terminal=await app.inject(url(2));
  strictEqual(terminal.statusCode,200);
  deepStrictEqual(terminal.json(),{repository:'acme/app',revision:commit,package:'pkg',files:['pkg/c.ts'],offset:2,nextOffset:null});
  const empty=await app.inject(url(9));
  strictEqual(empty.statusCode,200);deepStrictEqual(empty.json().files,[]);strictEqual(empty.json().nextOffset,null);
  mode('short');
  const incomplete=await app.inject(url(0));
  strictEqual(incomplete.statusCode,503);
  deepStrictEqual(incomplete.json(),{error:'The package file listing did not finish. Try again.'});
  strictEqual(incomplete.headers['x-repository-access'],undefined);
  const skippedPrefix=await app.inject(url(2));
  strictEqual(skippedPrefix.statusCode,503);ok(!('nextOffset' in skippedPrefix.json()));
  mode('lookahead');
  const continuation=await app.inject(url());
  strictEqual(continuation.statusCode,200);deepStrictEqual(continuation.json(),initial.json());
});

test('an unterminated tree stream cannot publish a graph or begin embedding',async t=>{
  const {repo,commit,path}=fixture(t),mode=controlledStream(t);
  const store=openStore(':memory:',[]);t.after(()=>store.close());
  const key={repository:'acme/app',commit},opts={...key,repositoryPath:path,graph:store.graph,changedPaths:Object.keys(files)};
  mode('unterminated');
  await rejects(buildRevisionSnapshot(opts),/incomplete tree path frame/);
  strictEqual(store.graph.findSnapshot(key),undefined);
  mode('native');
  const built=await buildRevisionSnapshot(opts);
  ok('input' in built);
  store.graph.publishSnapshot(built.input);
  mode('unterminated');
  let calls=0;
  await rejects(embedRevision({...key,graph:store.graph,store:store.embeddings,repositoryPath:path,chunkCap:10,
    settings:{model:'fixture-model',batchSize:4,fetch:async()=>{calls++;throw new Error('unexpected provider call');}}}),/incomplete tree path frame/);
  strictEqual(calls,0);
  strictEqual(store.embeddings.progress(key.repository,key.commit,'fixture-model'),undefined);
});
