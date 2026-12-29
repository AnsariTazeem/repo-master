import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { startFakeSie } from './support/fake-sie.ts';

const cli = fileURLToPath(new URL('../scripts/eval-retrieval.ts',import.meta.url));
const run = promisify(execFile);
const portableEnv = (): NodeJS.ProcessEnv => process.platform === 'win32'
  ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } : { PATH:'/usr/bin:/bin' };

function work(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'eval-command-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'tests','fixtures'),{recursive:true});
  // The command-selection control needs no indexed source. Real labeled-source accuracy
  // is exercised by the separate existing repository-fixture retrieval suite.
  writeFileSync(join(root,'tests','fixtures','retrieval-questions.json'),JSON.stringify({merges:[],spans:[],questions:[]}));
  return root;
}

test('malformed or extra CLI options fail before starting work, even with a synthetic key',t=>{
  const root=work(t);
  for(const args of [['--ranker'],['--ranker','unknown'],['--ranker','sie','--ranker','baseline'],['--extra'],['--ranker','baseline','extra']]) {
    const result=spawnSync(process.execPath,[cli,...args],{cwd:root,env:{...portableEnv(),SIE_API_KEY:'synthetic-test-only'},encoding:'utf8',timeout:5000});
    equal(result.status,2);match(result.stderr,/Usage:/);ok(!existsSync(join(root,'.cache')));
  }
  for(const ranker of ['sie','hybrid']) {
    const result=spawnSync(process.execPath,[cli,'--ranker',ranker],{cwd:root,env:portableEnv(),encoding:'utf8',timeout:5000});
    equal(result.status,1);match(result.stderr,/needs SIE_API_KEY/);ok(!existsSync(join(root,'.cache')));
  }
});

test('an ambient key and stale hosted files never make the default or explicit baseline contact a provider',async t=>{
  const root=work(t),cache=join(root,'.cache'),fake=await startFakeSie();
  try {
    mkdirSync(cache);
    const oldSie=join(cache,'retrieval-eval-sie.json'),oldHybrid=join(cache,'retrieval-eval-hybrid.json');
    writeFileSync(oldSie,'incompatible older ranking report');
    writeFileSync(oldHybrid,'incompatible older hybrid report');
    const fakeRuntime=join(root,'fake-runtime');mkdirSync(fakeRuntime);writeFileSync(join(fakeRuntime,'sentinel'),'safe');
    const env={...portableEnv(),SIE_API_KEY:'synthetic-test-only',SIE_BASE_URL:fake.url,
      AWS_ACCESS_KEY_ID:'synthetic-test-only',GITHUB_TOKEN:'synthetic-test-only',
      HTTP_PROXY:fake.url,HTTPS_PROXY:fake.url,NO_PROXY:'',NODE_USE_ENV_PROXY:'1',ORIGIN_SECRET:'synthetic-test-only',
      REPO_MASTER_GIT_ROOT:fakeRuntime,REPO_MASTER_DATA:join(fakeRuntime,'db')};
    for(const args of [[],['--ranker','baseline']]) {
      const {stdout,stderr}=await run(process.execPath,[cli,...args],{cwd:root,env,timeout:30_000});
      match(stdout,/baseline: recall@3 \d+\/\d+/);match(stdout,/Hosted rankers were not requested/);
      ok(!stdout.includes('synthetic-test-only')&&!stderr.includes('synthetic-test-only'));
      const report=JSON.parse(readFileSync(join(cache,'retrieval-eval-baseline.json'),'utf8'));
      equal(report.ranker,'baseline');equal(report.questions.length,6);
      ok(report.questions.every((row:{ranker:string;status:string})=>row.ranker==='baseline'&&row.status==='ok'));
      match(report.dataset,/^[a-f0-9]{64}$/);
      equal(fake.calls.length,0);deepEqual(readdirSync(fakeRuntime),['sentinel']);
      equal(readFileSync(oldSie,'utf8'),'incompatible older ranking report');
      equal(readFileSync(oldHybrid,'utf8'),'incompatible older hybrid report');
      ok(!existsSync(join(cache,'retrieval-compare.json')));
    }
  } finally { await fake.close(); }
});

test('the baseline execution boundary keeps only its dedicated fixture root and safe local Git context',t=>{
  const root=work(t);
  const url=new URL('../src/server/config/evaluation-command.ts',import.meta.url).href;
  const code=`import { baselineEvaluationEnvironment } from ${JSON.stringify(url)};const env=baselineEvaluationEnvironment(${JSON.stringify(root)});console.log(JSON.stringify({keys:Object.keys(env).sort(),root:env.REPO_MASTER_FIXTURE_GIT_ROOT,scope:env.GIT_ALLOW_PROTOCOL}));`;
  const dedicated=join(root,'dedicated'),runtime=join(root,'not-runtime');
  const result=spawnSync(process.execPath,['--input-type=module','-e',code],{
    cwd:root,env:{...portableEnv(),REPO_MASTER_FIXTURE_GIT_ROOT:dedicated,REPO_MASTER_GIT_ROOT:runtime,
      SIE_API_KEY:'synthetic-test-only',GIT_CONFIG_GLOBAL:'synthetic-test-only',NODE_USE_ENV_PROXY:'1',AWS_PROFILE:'synthetic'},encoding:'utf8',timeout:5000});
  equal(result.status,0);
  const record=JSON.parse(result.stdout);
  equal(record.root,dedicated);equal(record.scope,'');
  for(const key of ['SIE_API_KEY','REPO_MASTER_GIT_ROOT','NODE_USE_ENV_PROXY','AWS_PROFILE']) ok(!record.keys.includes(key));
});

test('an explicitly selected hosted reranker uses only the local fake transport and marks saved comparisons',async t=>{
  const root=work(t),cache=join(root,'.cache'),fake=await startFakeSie();
  try {
    const env={...portableEnv(),SIE_API_KEY:'synthetic-test-only',SIE_BASE_URL:fake.url};
    await run(process.execPath,[cli],{cwd:root,env,timeout:30_000});
    equal(fake.calls.length,0);
    const {stdout,stderr}=await run(process.execPath,[cli,'--ranker','sie'],{cwd:root,env,timeout:30_000});
    match(stdout,/Explicit hosted evaluation: sie/);match(stdout,/previously saved lexical baseline \(not run again\)/);
    ok(!stdout.includes('synthetic-test-only')&&!stderr.includes('synthetic-test-only'));
    equal(fake.calls.length,6);
    ok(fake.calls.every(call=>call.operation==='score'&&call.authorization==='Bearer synthetic-test-only'));
    const report=JSON.parse(readFileSync(join(cache,'retrieval-eval-sie.json'),'utf8'));
    equal(report.ranker,'sie');equal(report.questions.length,6);
    ok(report.questions.every((row:{ranker:string;status:string})=>row.ranker==='sie'&&row.status==='ok'));
    equal(report.dataset,JSON.parse(readFileSync(join(cache,'retrieval-eval-baseline.json'),'utf8')).dataset);
    ok(existsSync(join(cache,'retrieval-compare.json')));
    ok(!existsSync(join(cache,'retrieval-eval-hybrid.json')));
  } finally { await fake.close(); }
});
