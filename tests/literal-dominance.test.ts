import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { hasPortableGitLocale } from '../src/server/config/index.ts';
import { withRepositoryFence } from '../src/server/access/index.ts';
import { publicGitConfig, publicGitEnv, publicGitRules } from '../src/server/git/public-fetch-policy.ts';
import { searchFixedGroup, searchRevision, tryCompactFixedGroup, validCompactGrepOutput } from '../src/server/indexing/dependent-search.ts';
import { fixedLiteralChunkSize, pruneLiteralPatterns } from '../src/server/indexing/literal-dominance.ts';
import { createSourceRepository } from './support/blobless-repo.ts';

test('registered local Git accepts only independently validated locale settings', () => {
  assert.equal(hasPortableGitLocale({}), true);
  assert.equal(hasPortableGitLocale({ LC_ALL: 'C', LC_CTYPE: 'C.UTF-8', LC_COLLATE: 'POSIX', LANG: 'c.utf8' }), true);
  for (const name of ['LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LANG'] as const) {
    assert.equal(hasPortableGitLocale({ LC_ALL: 'C', [name]: 'tr_TR.UTF-8' }), false);
    assert.equal(hasPortableGitLocale({ [name]: '' }), true);
  }
});

const oracle = (terms: string[]) => terms.filter(term =>
  !terms.some(shorter => shorter.length < term.length && term.includes(shorter)));

test('proper-shorter literal witnesses preserve retained order and handle overlaps, suffixes and duplicates', async () => {
  const terms = ['pkg/alpha.js', 'alpha', 'a', 'a', 'xxedge-tail', 'edge-tail', 'tail',
    'tail-extra', 'normal', 'normal', 'X', 'xXx', 'ababa', 'bab', 'ba', 'unrelated'];
  assert.deepEqual(await pruneLiteralPatterns(terms), oracle(terms));
  const generated = Array.from({ length: 317 }, (_, i) => {
    const seed = createHash('sha256').update(String(i)).digest('hex');
    return i % 4 === 0 ? seed.slice(2, 6) : seed.slice(0, 20);
  });
  const mixed = [...generated, ...generated.slice(0, 30).map(term => 'prefix/'+term+'/suffix')];
  assert.deepEqual(await pruneLiteralPatterns(mixed), oracle(mixed));
});

test('unsupported and bounded input declines the entire original group, even after eligible terms', async () => {
  for (const bad of ['', 'é', 'line\nbreak', 'tab\tterm', 'x\0y', 'x\\E', 'a'.repeat(4097)]) {
    assert.equal(await pruneLiteralPatterns(['alpha','prefix-alpha',bad]), undefined);
  }
  assert.equal(await pruneLiteralPatterns(Array<string>(32_769).fill('alpha')), undefined);
  assert.equal(await pruneLiteralPatterns(Array<string>(70).fill('Z'.repeat(4096))), undefined,
    'an original 2k native chunk must fit the conservative argv bound');
  const distinct = Array.from({length:1_200}, (_, i) => createHash('sha256').update('left'+i).digest('hex') +
    createHash('sha256').update('right'+i).digest('hex'));
  assert.equal(await pruneLiteralPatterns(distinct), undefined, 'state-cap refusal does not return partial survivors');
});

test('compaction cannot redistribute several individually allowed original chunks into oversized argv', async () => {
  const terms: string[] = [];
  for (let chunk=0; chunk<2; chunk++) {
    for (let i=0; i<45; i++) terms.push('Z'.repeat(4000)+String(chunk*45+i).padStart(4,'0'));
    for (let i=45; i<1999; i++) terms.push('ax');
    terms.push('x');
  }
  assert.equal(terms.length, 4000);
  assert.equal(await pruneLiteralPatterns(terms), undefined, 'reduced chunk argument cap must be independently checked');
});

const longGroup = () => [...Array.from({length:2400}, (_,i)=>'fixture-prefix-'+i+'/target'), '/target', 'independent'];
const fixtureScope=(assertCurrent:()=>void,signal?:AbortSignal)=>({
  repository:'fixture/scope', dataKey:'artifact:'+randomUUID(), assert:assertCurrent, signal,
});

test('loss of currentness and cancellation during cooperative planning cannot become an optimization decline', async () => {
  let valid = true;
  const error = new Error('Original generated scope is no longer current');
  await assert.rejects(withRepositoryFence(fixtureScope(()=>{if (!valid) throw error;}), async()=>{
    setImmediate(()=>{valid=false;});
    await pruneLiteralPatterns(longGroup());
  }), error);
  const controller = new AbortController();
  const interrupted = new Error('Original generated operation cancelled');
  await assert.rejects(withRepositoryFence(fixtureScope(()=>{},controller.signal), async()=>{
    setImmediate(()=>controller.abort(interrupted));
    await pruneLiteralPatterns(longGroup());
  }), interrupted);
  assert.deepEqual(await pruneLiteralPatterns(longGroup()), ['/target','independent'], 'failed or cancelled plan releases private capacity');
});

test('concurrent independent plans do not share result or wait while another plan yields', async () => {
  const first = withRepositoryFence(fixtureScope(()=>{}),()=>pruneLiteralPatterns(longGroup()));
  const second = withRepositoryFence(fixtureScope(()=>{}),()=>pruneLiteralPatterns(['prefix-x','x']));
  assert.equal(await second, undefined);
  assert.deepEqual(await first, ['/target','independent']);
});

test('one speculative group holds capacity through native read, with contention and failure releasing it', async () => {
  let started!:()=>void, resume!:()=>void;
  const begun=new Promise<void>(resolve=>{started=resolve;});
  const blocked=new Promise<void>(resolve=>{resume=resolve;});
  const first=new Set<string>(), second=new Set<string>();
  const waiting=tryCompactFixedGroup(longGroup(),first,async()=>{
    started();await blocked;return {paths:['first-only'],rawBytes:60};
  });
  await begun;
  assert.equal(await tryCompactFixedGroup(longGroup(),second,async()=>{
    throw new Error('Contending speculative work must not read');
  }),undefined);
  assert.deepEqual([...second],[]);
  resume();
  assert.equal(await waiting,true);
  assert.deepEqual([...first],['first-only']);
  const stopped=new Error('Original native operation stopped');
  await assert.rejects(tryCompactFixedGroup(longGroup(),second,async()=>{throw stopped;}),stopped);
  assert.equal(await tryCompactFixedGroup(longGroup(),second,async()=>({paths:['second-only'],rawBytes:60})),true);
  assert.deepEqual([...second],['second-only']);
});

test('speculative raw Git record framing certifies exact pin, nonempty path, code and count', () => {
  const prefix='a'.repeat(40)+':';
  const row=(path:string)=>Buffer.from(prefix+path+'\0');
  assert.equal(validCompactGrepOutput(row('different\tname.ts'),prefix,0,1),true);
  assert.equal(validCompactGrepOutput(Buffer.concat([row('a'),row('b')]),prefix,0,2),true);
  assert.equal(validCompactGrepOutput(Buffer.alloc(0),prefix,1,0),true);
  assert.equal(validCompactGrepOutput(Buffer.alloc(0),prefix,0,1),false);
  assert.equal(validCompactGrepOutput(row('a'),prefix,1,1),false);
  assert.equal(validCompactGrepOutput(row(''),prefix,0,1),false);
  assert.equal(validCompactGrepOutput(Buffer.from('b'.repeat(40)+':p\0'),prefix,0,1),false);
  assert.equal(validCompactGrepOutput(Buffer.from(prefix+'no-terminator'),prefix,0,1),false);
  assert.equal(validCompactGrepOutput(Buffer.concat([row('a'),row('b')]),prefix,0,1),false);
});

test('successful compacted native groups publish only exact staged membership and skip original calls', async () => {
  const original=longGroup(), compacted=['/target','independent'], output=new Set(['prior']);
  const seen: string[][] = [];
  const ok=await searchFixedGroup(original,compacted,output,async (terms,bound)=>{
    seen.push(terms);
    assert.ok(bound && bound.bytes < 64*1024*1024 && bound.records > 0);
    return {paths:['target.ts','target.ts','independent.ts'],rawBytes:150};
  });
  assert.equal(ok,true);
  assert.deepEqual(seen,[compacted]);
  assert.deepEqual([...output],['prior','target.ts','independent.ts']);
});

test('any speculative native diagnostic or cumulative raw-byte overflow replays exact original chunks', async () => {
  // A direct group seam with more than one compacted chunk; the read callback
  // is intentionally deterministic so no giant fixture/output allocation is needed.
  const original=Array.from({length:4_001},(_,i)=>'original-'+i);
  const compacted=original.slice(0,2_001);
  const expected=[original.slice(0,2000),original.slice(2000,4000),original.slice(4000)];
  for (const mode of ['diagnostic','bytes','records'] as const) {
    const output=new Set(['prior']), seen: string[][] = [];
    let trials=0;
    const ok=await searchFixedGroup(original,compacted,output,async (terms,bound)=>{
      if (bound) {
        trials++;
        if(trials===1)return {paths:['discard-me'],rawBytes:bound.bytes-1};
        if(mode==='diagnostic')return undefined;
        if(mode==='bytes')return {paths:['discard-too'],rawBytes:bound.bytes+1};
        return {paths:Array<string>(bound.records+1).fill('discard-too'),rawBytes:0};
      }
      seen.push(terms);
      return {paths:['native-'+seen.length],rawBytes:60};
    });
    assert.equal(ok,true);
    assert.equal(trials,2);
    assert.deepEqual(seen,expected);
    assert.deepEqual([...output],['prior','native-1','native-2','native-3']);
  }
});

test('original native incompleteness survives replay; authority/timeouts are not converted into fallback', async () => {
  const original=longGroup(), compacted=['/target','independent'], output=new Set<string>();
  const attempted: string[][] = [];
  const complete = await searchFixedGroup(original,compacted,output,async (terms,bound)=>{
    attempted.push(terms);
    if(bound)return undefined;
    return undefined;
  });
  assert.equal(complete,false);
  assert.deepEqual(attempted,[compacted,original.slice(0,2000)]);
  assert.deepEqual([...output],[]);
  let calls=0;
  const error=new Error('Git read timed out.');
  await assert.rejects(searchFixedGroup(original,compacted,output,async ()=>{
    calls++;
    throw error;
  }),error);
  assert.equal(calls,1);
  assert.deepEqual([...output],[]);
  let current=true;
  const accessLost=new Error('Generated original grant lost after staged native data');
  await assert.rejects(withRepositoryFence(fixtureScope(()=>{if(!current)throw accessLost;}),()=>
    searchFixedGroup(original,compacted,output,async ()=>{
      current=false;
      return {paths:['must-not-publish'],rawBytes:80};
    })),accessLost);
  assert.deepEqual([...output],[]);
});

test('verified Linux native fixed OR agrees with independently chunked Git on actual generated tree',
  {skip:process.platform!=='linux'}, async t=>{
    const source=createSourceRepository(), root=mkdtempSync(join(tmpdir(),'repo-master-fixed-literal-'));
    t.after(()=>{source.remove();rmSync(root,{recursive:true,force:true});});
    const artifact=randomUUID(), path=join(root,'.public-imports',artifact,'fixture','native.git');
    const commit=source.commit({
      '.gitattributes':'*.marked.ts -diff\n',
      'src/normal.ts':'import x from "fixture-prefix-99/target";\n',
      'src/sp ace.ts':'/target\n',
      'src/special\tname.ts':'/target\n',
      'src/é.ts':'independent\n',
      'src/alias.ts':'independent\n',
      'src/unmatched.ts':'no match\n',
      'src/punctuation.ts':'literal ?*[] inside text\n',
      'src/marked.marked.ts':'/target\n',
      'src/binary.ts':Buffer.concat([Buffer.from([0]),Buffer.from('/target\n')]),
      'src/oversized.ts':'/target\n'+'x'.repeat(1024*1024),
      'docs/not-code.md':'/target\n',
      'node_modules/generated.ts':'/target\n',
    });
    mkdirSync(dirname(path),{recursive:true});
    execFileSync('/usr/bin/git',['clone','--bare','--no-hardlinks','--',source.dir,path],{stdio:'pipe'});
    writeFileSync(join(path,'config'),publicGitConfig('https://github.com/fixture/native.git',0,false),{mode:0o600});
    const patterns=[...longGroup(),'prefix ?*[] suffix','?*[]'], reduced=await pruneLiteralPatterns(patterns);
    assert.deepEqual(reduced,['/target','independent','?*[]']);
    const chunks=(terms:string[])=>{
      const found=new Set<string>();
      for(let i=0;i<terms.length;i+=fixedLiteralChunkSize){
        const run=spawnSync('/usr/bin/git',[
          '--git-dir='+path,...publicGitRules.flatMap(rule=>['-c',rule]),
          'grep','-l','-z','-I','-F','--no-color',...terms.slice(i,i+fixedLiteralChunkSize).flatMap(term=>['-e',term]),
          commit,'--','*.ts',
        ],{env:{...publicGitEnv,GIT_ALLOW_PROTOCOL:''},maxBuffer:64*1024*1024});
        assert.ok(run.status===0||run.status===1);
        assert.equal(run.stderr.length,0);
        for(const row of run.stdout.toString('utf8').split('\0').filter(Boolean)){
          assert.ok(row.startsWith(commit+':'));found.add(row.slice(commit.length+1));
        }
      }
      return [...found].sort();
    };
    const expected=chunks(patterns);
    assert.deepEqual(chunks(reduced!),expected);
    const absent=[...Array.from({length:2400},(_,i)=>'prefix-'+i+'/absent-marker'),'/absent-marker'];
    assert.deepEqual(chunks(absent),[]);
    const objectCount=()=>execFileSync('/usr/bin/git',['--git-dir='+path,'count-objects','-v'],{
      env:{...publicGitEnv,GIT_ALLOW_PROTOCOL:''},encoding:'utf8',
    });
    const objectsBefore=objectCount();
    assert.ok(expected.includes('src/oversized.ts') && expected.includes('src/special\tname.ts'));
    assert.ok(!expected.includes('src/binary.ts') && !expected.includes('docs/not-code.md'));
    await withRepositoryFence({repository:'fixture/native',dataKey:'artifact:'+artifact,assert(){}},async()=>{
      const result=await searchRevision(path,commit,[{patterns,extensions:['.ts']}],true);
      assert.deepEqual([...result.paths].sort(),expected);
      assert.equal(result.notDownloaded,0);assert.equal(result.oversized,0);
      const none=await searchRevision(path,commit,[{patterns:absent,extensions:['.ts']}],true);
      assert.deepEqual([...none.paths],[]);assert.equal(none.notDownloaded,0);
    });
    assert.equal(objectCount(),objectsBefore);
  });
