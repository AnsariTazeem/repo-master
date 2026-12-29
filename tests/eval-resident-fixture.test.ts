import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { assertResidentGitEvaluation, fetchBlobs, runGit, runGitSync, spawnScopedGitRead, withResidentGitEvaluation } from '../src/server/git/index.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import type { RepositoryRecord } from '../src/server/repositories/index.ts';
import { startFakeSie } from './support/fake-sie.ts';
import { withVerifiedEvaluationFixture } from '../scripts/eval-retrieval-fixture.ts';

const exec = promisify(execFile);
const portableEnv = (): NodeJS.ProcessEnv => process.platform === 'win32'
  ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  : { PATH: '/usr/bin:/bin' };

function synthetic(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'resident-retrieval-eval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const donor = join(root, 'donor.git');
  const fixtureRoot = join(root, 'fixture-cache');
  const reader = join(fixtureRoot, 'local', 'fixture.git');
  const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env = { ...portableEnv(), HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: nullFile, GIT_CONFIG_GLOBAL: nullFile,
    GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
    GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z' };
  const git = (args: string[], input?: string, path?: string) => {
    const run = spawnSync('git', [...(path ? ['--git-dir=' + path] : []), ...args], {env, input, encoding:'utf8'});
    equal(run.status, 0, run.stderr); return run.stdout.trim();
  };
  git(['init','--bare','--quiet','--template=', donor]);
  const source = 'export function retries(): number {\n  return 3;\n}\n';
  const beforeBlob = git(['hash-object','-w','--stdin'],source.replace('return 3', 'return 2'), donor);
  const afterBlob = git(['hash-object','-w','--stdin'],source, donor);
  const nestedBlob = git(['hash-object','-w','--stdin'],'Nested unchanged text\n', donor);
  const nestedTree = git(['mktree'],`100644 blob ${nestedBlob}\tinfo.txt\n`, donor);
  const extras = `040000 tree ${nestedTree}\tnested\n160000 commit ${'1'.repeat(40)}\tforeign-module\n`;
  const beforeTree = git(['mktree'],`100644 blob ${beforeBlob}\tretry.ts\n`+extras, donor);
  const afterTree = git(['mktree'],`100644 blob ${afterBlob}\tretry.ts\n`+extras, donor);
  const before = git(['commit-tree',beforeTree], 'Previous retries\n', donor);
  const landed = git(['commit-tree',afterTree,'-p',before], 'Update retries\n', donor);
  git(['update-ref','refs/heads/main',landed], undefined, donor);
  mkdirSync(join(fixtureRoot, 'local'), { recursive: true });
  cpSync(donor, reader, { recursive:true });
  git(['config','remote.origin.url',donor], undefined, reader);
  // A real native local checkout with a genuine missing object, not a mocked
  // Git response. Only the reader's loose object is removed.
  const loose = (id: string) => join(reader, 'objects', id.slice(0, 2), id.slice(2));
  const blobFile = loose(afterBlob);
  ok(existsSync(blobFile));
  const catalog: RepositoryRecord[] = [{owner:'local', name:'fixture', defaultBranch:'main', merges:[
    {number:1, url:'https://example.test/local/fixture/pull/1', before, landed, basis:'squash'},
  ]}];
  mkdirSync(join(root,'tests','fixtures'),{recursive:true});
  writeFileSync(join(root,'tests','fixtures','retrieval-questions.json'), JSON.stringify({
    merges:[{repository:'local/fixture',merge:1,landed}],
    spans:[{id:'retries',merge:1,repository:'local/fixture',path:'retry.ts',startLine:1,endLine:3,anchor:'return 3'}],
    questions:[{id:'q-retries',merge:1,question:'Where does retries return the updated limit?',required:['retries']}],
  }));
  return {root, donor, fixtureRoot, reader, before, landed, blobFile, beforeBlobFile:loose(beforeBlob), nestedTreeFile:loose(nestedTree), catalog};
}

function snapshot(root: string): Record<string,string> {
  const files: Record<string,string> = {};
  const visit = (path: string) => {
    for (const entry of readdirSync(path,{withFileTypes:true})) {
      const full = join(path,entry.name);
      if(entry.isDirectory()) visit(full);
      else if(entry.isFile()) files[relative(root,full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
      else throw new Error('Unexpected fixture entry');
    }
  };
  visit(root); return files;
}

function command(catalog: RepositoryRecord[], ranker: 'baseline'|'sie') {
  const url = new URL('../scripts/eval-retrieval-run.ts',import.meta.url).href;
  return ['--input-type=module','-e',`import { runEvaluation } from ${JSON.stringify(url)}; try { await runEvaluation(${JSON.stringify(ranker)},${JSON.stringify(catalog)}); } catch (error) { console.error(error.message); process.exitCode=1; }`];
}

test('real labeled resident pair is scored without changing Git objects or invoking an ambient provider',async t=>{
  const f=synthetic(t), fake=await startFakeSie();
  try {
    const original=snapshot(f.reader), donor=snapshot(f.donor);
    const env={...portableEnv(), REPO_MASTER_FIXTURE_GIT_ROOT:f.fixtureRoot, SIE_API_KEY:'synthetic-test-only', SIE_BASE_URL:fake.url};
    const run=await exec(process.execPath,command(f.catalog,'baseline'),{cwd:f.root,env,timeout:30_000});
    match(run.stdout,/baseline: labeled questions recall@3 1\/1/);
    const report=JSON.parse(readFileSync(join(f.root,'.cache','retrieval-eval-baseline.json'),'utf8'));
    equal(report.labeled.questions.length,1);
    equal(report.labeled.found,1);
    equal(fake.calls.length,0); deepEqual(snapshot(f.reader),original);deepEqual(snapshot(f.donor),donor);
    // Hosted ranker remains opt-in; the original CLI argument/key/fixed-pool
    // controls are independently covered by eval-command-safety.test.ts.
    const hosted=await exec(process.execPath,command(f.catalog,'sie'),{cwd:f.root,env,timeout:30_000});
    match(hosted.stdout,/sie: labeled questions recall@3/);
    equal(fake.calls.length,7); // six fixed-pool questions and the real labeled request
    ok(fake.calls.every(call=>call.operation==='score'&&call.authorization==='Bearer synthetic-test-only'));
    deepEqual(snapshot(f.reader),original);deepEqual(snapshot(f.donor),donor);
  } finally { await fake.close(); }
});

test('real labeled sparse pair refuses BOTH modes before provider scoring, report writes or materialization',async t=>{
  const f=synthetic(t);rmSync(f.blobFile);const fake=await startFakeSie();
  try {
    const reader=snapshot(f.reader),donor=snapshot(f.donor);
    const env={...portableEnv(), REPO_MASTER_FIXTURE_GIT_ROOT:f.fixtureRoot, SIE_API_KEY:'synthetic-test-only',SIE_BASE_URL:fake.url};
    for (const ranker of ['baseline','sie'] as const) {
      const run=await exec(process.execPath,command(f.catalog,ranker),{cwd:f.root,env,timeout:30_000}).then(
        ()=>{throw new Error('Expected incomplete fixture rejection');}, error=>error as {code:number;stdout:string;stderr:string});
      equal(run.code,1);match(run.stderr,/pinned evaluation fixture is incomplete/);
      equal(run.stdout,'');ok(!existsSync(join(f.root,'.cache')));ok(!existsSync(f.blobFile));
      equal(fake.calls.length,0);deepEqual(snapshot(f.reader),reader);deepEqual(snapshot(f.donor),donor);
    }
    const retained=join(f.root,'.cache','retrieval-eval-baseline.json');
    mkdirSync(join(f.root,'.cache'));writeFileSync(retained,'previous successful report');
    await rejects(exec(process.execPath,command(f.catalog,'baseline'),{cwd:f.root,env,timeout:30_000}));
    equal(readFileSync(retained,'utf8'),'previous successful report');equal(fake.calls.length,0);
    deepEqual(snapshot(f.reader),reader);deepEqual(snapshot(f.donor),donor);
  } finally { await fake.close(); }
});

test('the evaluation Git boundary blocks any attempted public or local network command before dispatch',async t=>{
  const f=synthetic(t), reader=snapshot(f.reader);
  // --version does not touch any remote even if this guard regresses.
  await rejects(withResidentGitEvaluation(async()=>{
    await rejects(runGit(f.reader,['--version'],{publicNetwork:true}),/Evaluation attempted/);
  }),/Evaluation attempted/);
  await rejects(withResidentGitEvaluation(async()=>{
    throws(()=>runGitSync(f.reader,['--version'],{network:{remote:f.donor}}),/Evaluation attempted/);
  }),/Evaluation attempted/);
  await rejects(withResidentGitEvaluation(async()=>{
    await rejects(spawnScopedGitRead(f.reader,['--version']),/Evaluation attempted/);
  }),/Evaluation attempted/);
  // A write-capable invocation without a network flag is also refused.
  await rejects(withResidentGitEvaluation(async()=>{
    await rejects(runGit(f.reader,['update-ref','--stdin'],{input:''}),/Evaluation attempted/);
  }),/Evaluation attempted/);
  deepEqual(snapshot(f.reader),reader);
  // Outside the dedicated scope the unmodified general read contract remains.
  match((await runGit(f.reader,['cat-file','-t',f.landed])).toString('utf8'),/^commit\n$/);
});

test('a late missing blob is blocked before origin/fetch, but normal local materialization still works outside evaluation',async t=>{
  const f=synthetic(t);rmSync(f.blobFile);
  const original=snapshot(f.reader), donor=snapshot(f.donor);
  const unregister=registerLocalGitCheckout(f.reader);
  try {
    const wanted=[{commit:f.landed,path:'retry.ts'}];
    await rejects(withResidentGitEvaluation(async()=>{
      await rejects(fetchBlobs(f.reader,wanted),/Evaluation attempted/);
    }),/Evaluation attempted/);
    deepEqual(snapshot(f.reader),original);deepEqual(snapshot(f.donor),donor);
    // Positive control: ordinary application/local test behavior is unchanged,
    // and this exact missing object would otherwise have been downloaded.
    const result=await fetchBlobs(f.reader,wanted);
    equal(result.fetched,1);equal(result.files,1);equal(result.skipped.length,0);
    deepEqual(snapshot(f.donor),donor);
    ok(Object.keys(snapshot(f.reader)).some(path=>!Object.hasOwn(original,path)));
  } finally { unregister(); }
});

test('missing source after successful preflight cannot be fetched by the actual labeled retrieval route or silently scored',async t=>{
  const f=synthetic(t), donor=snapshot(f.donor);
  const unregister=registerLocalGitCheckout(f.reader);
  let sparse: Record<string,string> | undefined;
  try {
    await rejects(withVerifiedEvaluationFixture({ ranker:'baseline', catalog:f.catalog, gitRoot:f.fixtureRoot,
      fixturePath:join(f.root,'tests','fixtures','retrieval-questions.json') },async evaluate=>{
      // Simulate an external loss immediately after proving the exact pins.
      // The scope remains active through actual Fastify retrieval, indexing and
      // merge blob preparation. A registered local donor makes transfer
      // possible in the ordinary runtime, without any real upstream.
      rmSync(f.blobFile);
      sparse=snapshot(f.reader);
      try { return await evaluate(); }
      catch (error) { throws(()=>assertResidentGitEvaluation(),/Evaluation attempted/); throw error; }
    }),/Evaluation attempted|Retrieval for q-retries was not available/);
    ok(sparse);ok(!existsSync(f.blobFile));deepEqual(snapshot(f.reader),sparse);deepEqual(snapshot(f.donor),donor);
  } finally { unregister(); }
});

test('before-pin and nested-tree holes are refused; a tracked foreign Gitlink needs no object from another repository',async t=>{
  const f=synthetic(t);
  for (const path of [f.beforeBlobFile,f.nestedTreeFile]) {
    const contents=readFileSync(path);rmSync(path);
    let scored=false;
    await rejects(withVerifiedEvaluationFixture({ranker:'baseline',catalog:f.catalog,gitRoot:f.fixtureRoot,
      fixturePath:join(f.root,'tests','fixtures','retrieval-questions.json')},async()=>{scored=true;}),
      /pinned evaluation fixture is incomplete/);
    equal(scored,false);writeFileSync(path,contents);
  }
  // There is intentionally no object for the gitlink in this fixture.
  let verified=false;
  await withVerifiedEvaluationFixture({ranker:'baseline',catalog:f.catalog,gitRoot:f.fixtureRoot,
    fixturePath:join(f.root,'tests','fixtures','retrieval-questions.json')},async()=>{verified=true;});
  equal(verified,true);
});

test('a late denied read cannot spend on subsequent labeled reranking or embeddings, even with explicit hosted mode', async t=>{
  const fake=await startFakeSie();
  try {
    for (const ranker of ['sie','hybrid'] as const) {
      const f=synthetic(t),donor=snapshot(f.donor);
      const fixtureUrl=new URL('../scripts/eval-retrieval-fixture.ts',import.meta.url).href;
      const localUrl=new URL('../src/server/git/public-fetch-policy.ts',import.meta.url).href;
      const guardUrl=new URL('../src/server/git/index.ts',import.meta.url).href;
      // This subprocess is given only synthetic provider settings. A local donor
      // makes the old missing-blob transfer possible, without upstream access.
      const program=`import { rmSync } from 'node:fs'; import { withVerifiedEvaluationFixture } from ${JSON.stringify(fixtureUrl)};
      import { registerLocalGitCheckout } from ${JSON.stringify(localUrl)}; import { assertResidentGitEvaluation } from ${JSON.stringify(guardUrl)};
      const unregister=registerLocalGitCheckout(${JSON.stringify(f.reader)});
      try { await withVerifiedEvaluationFixture({ranker:${JSON.stringify(ranker)}, catalog:${JSON.stringify(f.catalog)}, gitRoot:${JSON.stringify(f.fixtureRoot)}}, async evaluate=>{
        rmSync(${JSON.stringify(f.blobFile)});
        try { await evaluate(); } catch(error) { assertResidentGitEvaluation(); throw error; }
      }); } catch(error) { console.error(error.message); process.exitCode=1; } finally { unregister(); }`;
      const expected=snapshot(f.reader);
      delete expected[relative(f.reader,f.blobFile)];
      const run=await exec(process.execPath,['--input-type=module','-e',program],{cwd:f.root,
        env:{...portableEnv(),SIE_API_KEY:'synthetic-test-only',SIE_BASE_URL:fake.url},timeout:30_000}).then(
        ()=>{throw new Error('Expected late fixture rejection');},error=>error as {code:number;stderr:string});
      equal(run.code,1);match(run.stderr,/Evaluation attempted/);equal(fake.calls.length,0);
      deepEqual(snapshot(f.reader),expected);deepEqual(snapshot(f.donor),donor);
    }
  } finally { await fake.close(); }
});
