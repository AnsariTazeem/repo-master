import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanStartEnvironment } from '../src/server/config/clean-start.ts';
import { loadConfig } from '../src/server/config/index.ts';
import { loopbackResponse } from '../scripts/clean-start-http.ts';

test('clean-start creates a minimal private execution environment and normal app defaults', t => {
  const dir = mkdtempSync(join(tmpdir(),'clean-env-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env = cleanStartEnvironment(dir);
  const keys = ['HOME','USERPROFILE','XDG_CONFIG_HOME','TMPDIR','TMP','TEMP','LANG','LC_ALL','TZ','PATH',
    'REPO_MASTER_DATA','REPO_MASTER_GIT_ROOT','HOST','PORT',
    ...(process.platform === 'win32' ? ['SystemRoot','WINDIR','APPDATA','LOCALAPPDATA'] : [])];
  deepEqual(Object.keys(env).sort(), keys.sort());
  deepEqual(loadConfig(env), { ...loadConfig({}),
    host:'127.0.0.1', port:0, databasePath:join(dir,'repo-master.db'), gitRoot:join(dir,'git') });
});

test('a real child receives no synthetic ambient credentials, proxy or service config', t => {
  const dir = mkdtempSync(join(tmpdir(),'clean-env-child-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const fake = {
    GITHUB_TOKEN:'synthetic', SIE_API_KEY:'synthetic', SIE_BASE_URL:'http://127.0.0.1:1',
    ORIGIN_SECRET:'synthetic', AWS_ACCESS_KEY_ID:'synthetic', AWS_PROFILE:'synthetic',
    GIT_CONFIG_GLOBAL:'synthetic', GIT_ASKPASS:'synthetic', HTTP_PROXY:'http://127.0.0.1:1',
    HTTPS_PROXY:'http://127.0.0.1:1', NO_PROXY:'synthetic', NODE_USE_ENV_PROXY:'1',
    NODE_OPTIONS:'--no-warnings', REPO_MASTER_WORKERS:'0', REPO_MASTER_DATA:'synthetic',
    REPO_MASTER_GIT_ROOT:'synthetic', HOST:'0.0.0.0', PORT:'1234',
  };
  const caller = { ...cleanStartEnvironment(dir), ...fake };
  const source = new URL('../src/server/config/clean-start.ts',import.meta.url).href;
  const probe = `
    import { spawnSync } from 'node:child_process';
    import { cleanStartEnvironment } from ${JSON.stringify(source)};
    const env=cleanStartEnvironment(${JSON.stringify(dir)});
    const keys=${JSON.stringify(Object.keys(fake).filter(key=>!['REPO_MASTER_DATA','REPO_MASTER_GIT_ROOT','HOST','PORT'].includes(key)))};
    const code='console.log(JSON.stringify({missing:'+JSON.stringify(keys)+'.every(key=>!(key in process.env)),root:process.env.REPO_MASTER_GIT_ROOT,db:process.env.REPO_MASTER_DATA,host:process.env.HOST,port:process.env.PORT}))';
    const child=spawnSync(process.execPath,['-e',code],{env,encoding:'utf8'});
    if (child.status!==0) throw Error('child failed');
    process.stdout.write(child.stdout);
  `;
  const output = execFileSync(process.execPath,['--input-type=module','-e',probe],{env:caller,encoding:'utf8',timeout:5000});
  deepEqual(JSON.parse(output),{missing:true,root:join(dir,'git'),db:join(dir,'repo-master.db'),host:'127.0.0.1',port:'0'});
});

test('loopback-only requests preserve responses, refuse redirects to other targets and bound oversized bodies', async t=>{
  const server = createServer((req,res)=>{
    if(req.url==='/large'){res.end(Buffer.alloc(1024*1024+1));return;}
    if(req.url==='/redirect'){res.writeHead(302,{Location:'http://example.invalid/'}).end('redirect');return;}
    res.writeHead(200,{'Content-Type':'application/json'}).end('{"status":"ok"}');
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  t.after(()=>new Promise<void>((done)=>server.close(()=>done())));
  const address = server.address();
  ok(address && typeof address==='object');
  const base='http://127.0.0.1:'+address.port;
  const response=await loopbackResponse(base,'/health');
  equal(response.ok,true);equal(response.headers.get('content-type'),'application/json');
  deepEqual(await response.json(),{status:'ok'});
  equal((await loopbackResponse(base,'/redirect')).status,302);
  await rejects(loopbackResponse(base,'http://example.invalid/'));
  await rejects(loopbackResponse(base,'/large'),/size bound/);
});
