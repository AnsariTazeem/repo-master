import { deepStrictEqual, strictEqual, rejects, throws } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { countTreeLeaves, maxPathFrameBytes, rawTreePathFrames, readTreeLevelListing } from '../src/server/git/tree-leaf-count.ts';
import { createMergeRepo } from './support/merge-repo.ts';

test('bounded raw frames conserve control and byte names even across arbitrary chunk splits',()=>{
  const paths=[Buffer.from('a-'),Buffer.from('a.c'),Buffer.from('a/n\t'),Buffer.from('a/n\n'),
    Buffer.from('a/é'),Buffer.from('a/\ufffd'),Buffer.from([0x61,0x2f,0xff]),Buffer.from('a0')];
  const bytes=Buffer.concat(paths.flatMap(path=>[path,Buffer.from([0])]));
  for(const width of [1,2,3,7,64]){
    const observed:string[]=[];
    const frames=rawTreePathFrames(path=>{observed.push(path.toString('hex'));return true;});
    for(let offset=0;offset<bytes.length;offset+=width)strictEqual(frames.push(bytes.subarray(offset,offset+width)),true);
    frames.finish();deepStrictEqual(observed,paths.map(path=>path.toString('hex')));
  }
});
test('malformed, partial, duplicate and unordered raw streams cannot become counts',()=>{
  for(const invalid of ['a\0\0','a\0a\0','b\0a\0','/a\0','a//b\0','a/../b\0','a/\0']){
    const frames=rawTreePathFrames(()=>true);
    throws(()=>frames.push(Buffer.from(invalid)),Error,invalid);
  }
  const partial=rawTreePathFrames(()=>true);partial.push(Buffer.from('a\0b'));
  throws(()=>partial.finish(),/incomplete tree path frame/);
  const over=rawTreePathFrames(()=>true);over.push(Buffer.alloc(maxPathFrameBytes,0x61));
  throws(()=>over.push(Buffer.from([0x61])),/oversized tree path frame/);
});
test('raw parser conserves a stream larger than the old total listing buffer without retaining its full inventory',()=>{
  let observed=0;
  const frames=rawTreePathFrames(()=>{observed++;return true;});
  const one=Buffer.alloc(1025,0x61);one[1024]=0;
  const entries=65_537;
  for(let i=0;i<entries;i++){
    one.write(String(i).padStart(6,'0'),0,6,'ascii');
    strictEqual(frames.push(one),true);
  }
  frames.finish();
  strictEqual(observed,entries);
  strictEqual(entries*one.length>64*1024*1024,true);
});

function controlledCount(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'tree-count-control-')),receipt=join(dir,'receipt'),file=join(dir,'git');
  writeFileSync(file,`#!/bin/sh
case " $* " in
  *" ls-tree -r --name-only -z "*)
    printf x >> "$RM_TEST_TREE_COUNT_RECEIPT"
    case "$RM_TEST_TREE_COUNT_MODE" in
      partial) printf 'a\\000b'; exit 0 ;;
      duplicate) printf 'a\\000a\\000'; exit 0 ;;
      unordered) printf 'b\\000a\\000'; exit 0 ;;
      empty) printf 'a\\000\\000'; exit 0 ;;
      diagnostic) printf 'a\\000'; printf 'fixture diagnostic' >&2; exit 0 ;;
      short) printf 'a\\000'; exec /bin/sleep 8 ;;
      failure) exit 1 ;;
      raw) printf 'a\\000\\377\\000'; exit 0 ;;
    esac ;;
  *" ls-tree -z "*)
    if [ "$RM_TEST_TREE_COUNT_MODE" = listing_failure ]; then exit 1; fi
    if [ "$RM_TEST_TREE_COUNT_MODE" = malformed_listing ]; then printf 'broken'; exit 0; fi
    if [ "$RM_TEST_TREE_COUNT_MODE" = listing_diagnostic ]; then
      printf '%s\\000' "$RM_TEST_TREE_LISTING_PREFIX"; printf 'fixture diagnostic' >&2; exit 0; fi ;;
esac
exec /usr/bin/git "$@"
`);
  chmodSync(file,0o700);
  const names=['PATH','RM_TEST_TREE_COUNT_RECEIPT','RM_TEST_TREE_COUNT_MODE','RM_TEST_TREE_LISTING_PREFIX'] as const;
  const previous=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  process.env.PATH=dir+(previous.PATH?delimiter+previous.PATH:'');
  process.env.RM_TEST_TREE_COUNT_RECEIPT=receipt;
  process.env.RM_TEST_TREE_COUNT_MODE='native';
  t.after(()=>{for(const name of names){const value=previous[name];if(value===undefined)delete process.env[name];else process.env[name]=value;}rmSync(dir,{recursive:true,force:true});});
  return {mode:(mode:string)=>{process.env.RM_TEST_TREE_COUNT_MODE=mode;},
    listingPrefix:(prefix:string)=>{process.env.RM_TEST_TREE_LISTING_PREFIX=prefix;},receipt};
}

test('metadata count rejects malformed/diagnostic/timeout streams and counts raw invalid UTF-8 once',async t=>{
  const repo=createMergeRepo(t,{'a/x.txt':'one','a/y.txt':'two'});
  const path=join(repo.root,'acme','app.git'),tree=execFileSync('/usr/bin/git',['-C',path,'rev-parse',repo.commits[0]+'^{tree}'],{encoding:'utf8'}).trim();
  const {mode}=controlledCount(t);
  for(const control of ['partial','duplicate','unordered','empty','diagnostic','failure']){
    mode(control);await rejects(countTreeLeaves(path,tree,5000));
  }
  mode('short');await rejects(countTreeLeaves(path,tree,300),/complete tree/);
  mode('raw');strictEqual(await countTreeLeaves(path,tree,5000),2);
  mode('native');strictEqual(await countTreeLeaves(path,tree,5000),2);
});

test('proven directory pressure is 503 without partial counts or a poisoned cache; exact subtree count coalesces',async t=>{
  const repo=createMergeRepo(t,{'a/x.txt':'same','b/x.txt':'same'});
  const {mode,receipt,listingPrefix}=controlledCount(t);
  const local=join(repo.root,'acme','app.git'),object=repo.commits[0]+'^{tree}';
  const direct=execFileSync('/usr/bin/git',['-C',local,'ls-tree','-z',object]);
  const firstEnd=direct.indexOf(0);
  strictEqual(direct.filter(byte=>byte===0).length,2);
  const first=direct.subarray(0,firstEnd).toString('utf8');
  deepStrictEqual(Buffer.from(first),direct.subarray(0,firstEnd),'exact valid first row, second row omitted');
  listingPrefix(first);
  await rejects(readTreeLevelListing(local,object,1,5000),/output exceeded its bound/);
  const app=createApp({gitRoot:repo.root,catalog:[repo.repository([])]});
  t.after(()=>app.close());
  const url='/api/repositories/acme/app/tree?revision='+repo.commits[0];
  for(const control of ['listing_failure','malformed_listing','listing_diagnostic','partial','diagnostic','failure']){
    mode(control);const result=await app.inject(url);
    strictEqual(result.statusCode,503,control);
    strictEqual('entries' in result.json(),false);
    strictEqual('total' in result.json(),false);
  }
  mode('native');
  const before=readFileSync(receipt,'utf8').length;
  const complete=await app.inject(url);
  strictEqual(complete.statusCode,200);
  deepStrictEqual(complete.json().entries.map((entry:{name:string;fileCount:number})=>[entry.name,entry.fileCount]),[['a',1],['b',1]]);
  strictEqual(readFileSync(receipt,'utf8').length-before,1,'identical tree OID traversed once per cold request');
  const again=await app.inject(url);deepStrictEqual(again.json(),complete.json());
  strictEqual(readFileSync(receipt,'utf8').length-before,1,'only complete count cached');
  strictEqual((await app.inject(url+'&path=missing')).statusCode,404);
  strictEqual((await app.inject(url+'&path=a/x.txt')).statusCode,400);
  strictEqual((await app.inject('/api/repositories/acme/app/tree?revision='+'0'.repeat(40))).statusCode,404);
});

test('native independent raw metadata oracle counts complete SHA1 and SHA256 trees without blob bodies',async t=>{
  const temp=mkdtempSync(join(tmpdir(),'tree-count-native-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const env={
    PATH:'/usr/bin:/bin',HOME:temp,LANG:'C',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_COUNT:'0',
    GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_AUTHOR_DATE:'2025-01-01T00:00:00Z',
    GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid',GIT_COMMITTER_DATE:'2025-01-01T00:00:00Z',
  };
  const names=new Set([...Object.keys(process.env).filter(name=>name.startsWith('GIT_')),...Object.keys(env)]);
  const saved=Object.fromEntries([...names].map(name=>[name,process.env[name]]));
  for(const name of names)delete process.env[name];Object.assign(process.env,env);
  t.after(()=>{for(const [name,value] of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
  for(const format of ['sha1','sha256'] as const){
    const gitRoot=join(temp,format),dir=join(gitRoot,'acme','app.git');
    mkdirSync(dirname(dir),{recursive:true});
    execFileSync('/usr/bin/git',['init','--bare','--quiet','--initial-branch=main','--template=','--object-format='+format,dir],{env});
    const git=(args:string[],input?:Buffer)=>execFileSync('/usr/bin/git',['--git-dir='+dir,...args],{env,stdio:['pipe','pipe','pipe'],...(input?{input}:{})});
    const width=format==='sha1'?40:64,missing='1'.repeat(width),missingTree='2'.repeat(width);
    const b=(name:string|Buffer)=>Buffer.isBuffer(name)?name:Buffer.from(name);
    const row=(mode:string,type:string,oid:string,name:string|Buffer)=>Buffer.concat([Buffer.from(mode+' '+type+' '+oid+'\t'),b(name),Buffer.from([0])]);
    const mk=(rows:Buffer[])=>git(['mktree','-z','--missing'],Buffer.concat(rows)).toString('ascii').trim();
    const leaf=(name:string|Buffer)=>row('100644','blob',missing,name);
    const near=['n-','n.c','n0','x\t','x\n'];
    const nested=mk(near.map(leaf));
    const branchNames=['b-','b.c','b0','\ufeff.x','\ufffd.x','back\\slash.x',Buffer.from([0xff,0x2e,0x78])];
    const branch=mk([...branchNames.map(leaf),row('040000','tree',nested,'b'),row('120000','blob',missing,'link'),row('160000','commit',missing,'vendor')]);
    const rootNames=['a-','a.c','a0'];
    const rootRows=[...rootNames.map(leaf),row('040000','tree',branch,'a')];
    const tree=mk(rootRows),commit=git(['commit-tree',tree,'-m','metadata-only fixture']).toString('ascii').trim();
    const expected=[...rootNames.map(b),...branchNames.map(name=>Buffer.concat([Buffer.from('a/'),b(name)])),
      ...near.map(name=>Buffer.from('a/b/'+name)),Buffer.from('a/link'),Buffer.from('a/vendor')].sort(Buffer.compare);
    const oracle=git(['ls-tree','-r','--name-only','-z',tree]);
    const actual:string[]=[];const frames=rawTreePathFrames(path=>{actual.push(path.toString('hex'));return true;});
    frames.push(oracle);frames.finish();
    deepStrictEqual(actual,expected.map(name=>name.toString('hex')));
    strictEqual(await countTreeLeaves(dir,tree),expected.length);
    strictEqual(await countTreeLeaves(dir,branch),expected.length-rootNames.length);
    await rejects(countTreeLeaves(dir,mk([...rootRows,row('040000','tree',missingTree,'absent')]),5000),/could not list the tree/);
    throws(()=>git(['cat-file','-e',missing])); // no source body was ever stored

    const app=createApp({gitRoot,catalog:[{owner:'acme',name:'app',defaultBranch:'main',merges:[]}]});
    try{
      const url='/api/repositories/acme/app/tree?revision='+commit;
      const root=await app.inject(url);strictEqual(root.statusCode,200);
      strictEqual(root.json().entries[0].fileCount,expected.length-rootNames.length,'invalid raw child is counted without aliasing U+FFFD');
      const unsupported=await app.inject(url+'&path=a');
      strictEqual(unsupported.statusCode,404);strictEqual('entries' in unsupported.json(),false);
    }finally{await app.close();}
  }
});
