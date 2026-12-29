import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/server/app.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { createPublicGithubClient } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/store.ts';

/** Empty, disposable, strict fixture. Only three smoke operations are routable.
 * The command always uses fixed loopback; tests use an ephemeral port to avoid
 * colliding with an operator's running fixture. Neither accepts a remote host. */
export async function startApiSmokeFixture(port: 0 | 43119, directory = tmpdir()) {
  const root=mkdtempSync(join(directory,'repo-master-local-api-contract-'));
  let store: ReturnType<typeof openStore> | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let closing: Promise<void> | undefined;
  const close=() => closing ??= (async () => {
    try { await app?.close(); }
    finally {
      try { store?.close(); }
      finally { rmSync(root,{recursive:true,force:true}); }
    }
  })();
  try {
    store=openStore(join(root,'smoke.sqlite'),[],{verifiedRuntime:true});
    const deny:typeof fetch=async()=>{ throw new Error('External requests are disabled in this smoke fixture.'); };
    const checker=createRepositoryProofChecker({store, github:createPublicGithubClient({fetch:deny})});
    app=createApp({store,visitors:store,repositoryAccess:{store,checker}});
    app.addHook('onRequest', (request, reply, done) => {
      const permitted = ((request.method === 'GET' || request.method === 'HEAD') && request.url === '/api/health') ||
        (request.method === 'GET' && request.url === '/api/repositories');
      if (!permitted) { void reply.code(404).send({ error:'Unknown smoke fixture route.' }); return; }
      done();
    });
    const origin=await app.listen({host:'127.0.0.1',port});
    return {origin,close};
  } catch(error) { await close(); throw error; }
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const fixture=await startApiSmokeFixture(43119);
  const stop=()=>{ void fixture.close().catch(()=>{process.exitCode=1;}); };
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  console.log(`Disposable API smoke fixture ready at ${fixture.origin}. Ctrl+C closes it.`);
}

