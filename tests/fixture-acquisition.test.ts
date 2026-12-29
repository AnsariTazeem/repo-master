import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { acquireFixtures, fixtureChildEnvironment, fixturePlan } from '../scripts/fixture-acquisition.ts';
import type { RepositoryRecord } from '../src/server/repositories/index.ts';

function scratch(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(),'repo-fixture-isolation-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  return base;
}
const pin='a'.repeat(40);
const repo = (owner='sample',name='one',before=pin,landed=pin): RepositoryRecord =>
  ({owner,name,defaultBranch:'main',merges:[{number:1,url:'',before,landed}]});
const native=(dir:string, args:string[], input?:string) => execFileSync('/usr/bin/git',['-C',dir,...args],{
  encoding:'utf8',input,env:{ ...fixtureChildEnvironment(true), GIT_AUTHOR_NAME:'Test', GIT_AUTHOR_EMAIL:'test@example.invalid',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.invalid'}}).trim();

test('canonical boundaries reject equal, nested, ancestor and alias paths before acquisition',async t=>{
  const b=scratch(t), app=join(b,'service'), git=join(app,'git'), db=join(app,'data','db.sqlite');
  mkdirSync(git,{recursive:true});mkdirSync(dirname(db));writeFileSync(db,'sentinel');
  symlinkSync(git,join(b,'alias'),'dir');
  const env={REPO_MASTER_GIT_ROOT:git,REPO_MASTER_DATA:db};
  for(const out of [git,join(git,'nested'),app,join(b,'alias','new'),dirname(db),join(dirname(db),'nested')]) {
    await rejects(fixturePlan([repo()],out,env,b));
  }
  deepEqual(readdirSync(git),[]);equal(readFileSync(db,'utf8'),'sentinel');
  equal((await fixturePlan([repo()],join(b,'dedicated'),env,b))[0].source,'https://github.com/sample/one.git');
});

test('mismatched or unrecognized later fixture is rejected before earlier destinations are populated',async t=>{
  const b=scratch(t), out=join(b,'fixture'), bad=join(out,'other','two.git');
  mkdirSync(bad,{recursive:true});writeFileSync(join(out,'.repo-master-fixtures'),'repo-master-fixtures/v1\n');writeFileSync(join(bad,'config'),'different owner');
  await rejects(acquireFixtures([repo(),repo('other','two')],out,{env:{}}));
  deepEqual(readdirSync(out).sort(),['.repo-master-fixtures','other']);equal(readFileSync(join(bad,'config'),'utf8'),'different owner');
});

test('the real CLI refuses a runtime root collision before touching disk, and readers ignore the generic root',t=>{
  const b=scratch(t);const env={PATH:'/usr/bin:/bin',REPO_MASTER_GIT_ROOT:join(b,'live'),REPO_MASTER_FIXTURE_GIT_ROOT:join(b,'live','nested')};
  const result=spawnSync(process.execPath,['scripts/fetch-fixture.ts'],{env,encoding:'utf8',timeout:5000});
  equal(result.status,1);match(result.stderr,/fixture directory/i);deepEqual(readdirSync(b),[]);
  const reader=spawnSync(process.execPath,['--input-type=module','-e',"import { fixtureGitRoot } from './tests/support/repository-fixtures.ts'; console.log(fixtureGitRoot)"],{env:{PATH:'/usr/bin:/bin',REPO_MASTER_GIT_ROOT:env.REPO_MASTER_GIT_ROOT},encoding:'utf8',timeout:5000});
  equal(reader.status,0);ok(reader.stdout.trim().endsWith('/.cache/fixtures/git'));
});
test('anonymous child environment contains only fixed execution settings; donor choice is explicit',async t=>{
  const b=scratch(t), out=join(b,'fixtures');
  const fake={GITHUB_TOKEN:'example',AWS_PROFILE:'example',HTTPS_PROXY:'example',GIT_CONFIG_GLOBAL:'example'};
  for(const env of [fixtureChildEnvironment(false),fixtureChildEnvironment(true)])for(const k in fake) {
    if (k==='GIT_CONFIG_GLOBAL') equal(env.GIT_CONFIG_GLOBAL,'/dev/null');else equal(k in env,false);
  }
  await rejects(fixturePlan([repo()],out,{REPO_MASTER_FETCH_BASE:'https://example.invalid/'},b));
  await rejects(fixturePlan([repo()],out,{REPO_MASTER_FIXTURE_FETCH_BASE:'relative/'},b));
  deepEqual(readdirSync(b),[]);
});
test('a genuine local donor yields exact pins and blob text, and repeat use leaves the pack unchanged',async t=>{
  const b=scratch(t), out=join(b,'fixtures'), mirrors=join(b,'mirror #1; archives'), donor=join(mirrors,'sample','one.git');
  mkdirSync(donor,{recursive:true});native(donor,['init','--bare','--quiet','--template=']);
  function commit(value:string,parent?:string){
    const blob=native(donor,['hash-object','-w','--stdin'],value);
    const tree=native(donor,['mktree'],'100644 blob '+blob+'\tfile.txt\n');
    return native(donor,['commit-tree',tree,...(parent?['-p',parent]:[]),'-m','fixture']);
  }
  const before=commit('one'),landed=commit('two',before);
  native(donor,['update-ref','refs/heads/main',landed]);
  const catalog=[repo('sample','one',before,landed)], env={REPO_MASTER_FIXTURE_FETCH_BASE:mirrors};
  const quiet={env,log:()=>{}};
  await acquireFixtures(catalog,out,quiet);
  const bare=join(out,'sample','one.git');
  for(const [p,s] of [[before,'one'],[landed,'two']]) equal(native(bare,['show',p+':file.txt']),s);
  equal(native(bare,['remote','get-url','origin']),donor);
  const packs=readdirSync(join(bare,'objects','pack')).sort();ok(packs.some(p=>p.endsWith('.pack')));
  await acquireFixtures(catalog,out,quiet);
  deepEqual(readdirSync(join(bare,'objects','pack')).sort(),packs);
});

test('an occupied unrelated directory is left intact',async t=>{
  const b=scratch(t), out=join(b,'work');
  mkdirSync(out);writeFileSync(join(out,'unrelated.txt'),'existing');
  await rejects(acquireFixtures([repo()],out,{env:{}}));
  deepEqual(readdirSync(out),['unrelated.txt']);equal(readFileSync(join(out,'unrelated.txt'),'utf8'),'existing');
});

test('the fixture config entry reads only dedicated path/mirror inputs', () => {
  const expected = { REPO_MASTER_GIT_ROOT:'/tmp/test-only-git',REPO_MASTER_DATA:'/tmp/test-only-data/db',
    REPO_MASTER_FETCH_BASE:'https://github.com/',REPO_MASTER_FIXTURE_FETCH_BASE:'/tmp/test-only-mirrors' };
  const child=spawnSync(process.execPath,['--input-type=module','-e',
    "import { fixtureCommandEnvironment } from './src/server/config/fixture-command.ts'; console.log(JSON.stringify(fixtureCommandEnvironment()))"],
    {env:{PATH:'/usr/bin:/bin',...expected,GITHUB_TOKEN:'synthetic',SIE_API_KEY:'synthetic',
      AWS_ACCESS_KEY_ID:'synthetic',HTTPS_PROXY:'synthetic',GIT_CONFIG_GLOBAL:'synthetic'},encoding:'utf8',timeout:5000});
  equal(child.status,0);deepEqual(JSON.parse(child.stdout),expected);
});
