import { deepStrictEqual, equal, ok, doesNotMatch } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { startApiSmokeFixture } from '../scripts/serve-api-contract-fixture.ts';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/index.ts';
import { defaultWorkspaceBudget } from '../src/server/packages/index.ts';
import { createSummaryService } from '../src/server/summary/index.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { fakeOverview, startFakeSie } from './support/fake-sie.ts';
import { savedAccessFixture, collection, workspace, access, pull, repositoryUrl } from './support/saved-access-fixture.ts';

const root = new URL('../', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), 'utf8');
type JsonSchema = {
  $ref?: string; type?: string | string[]; const?: unknown; enum?: unknown[]; oneOf?: JsonSchema[];
  properties?: Record<string,JsonSchema>; required?: string[]; additionalProperties?: boolean;
  items?: JsonSchema; minimum?: number; maximum?: number; minLength?: number; maxLength?: number;
  maxItems?: number; pattern?: string; description?: string;
};
type Operation = { operationId: string; parameters: {name: string; in: string; required: boolean}[]; responses: Record<string, { description: string; content?: Record<string,{schema:JsonSchema}> }>; 'x-contract-coverage': string };
const spec = JSON.parse(read('docs/api/openapi.json')) as { openapi: string; paths: Record<string, Record<string, Operation>>; components: {schemas: Record<string,JsonSchema>} };
const supportedSchemaKeywords=new Set(['$ref','type','const','enum','oneOf','properties','required','additionalProperties','items','minimum','maximum','minLength','maxLength','maxItems','pattern','description']);
/** Bounded validation of the actual response schema subset used by this contract.
 * Not a general JSON Schema or OpenAPI validator; a new unmodeled keyword must
 * be reviewed instead of being silently considered validated. */
function schemaErrors(schema:JsonSchema,value:unknown,path='$',depth=0):string[]{
  ok(depth<80,'Response schema recursion bound');
  for(const keyword of Object.keys(schema))ok(supportedSchemaKeywords.has(keyword),'Unmodeled response schema keyword '+keyword);
  if(schema.$ref){
    const prefix='#/components/schemas/';
    ok(schema.$ref.startsWith(prefix),'Only local component response schemas');
    const target=spec.components.schemas[schema.$ref.slice(prefix.length)];
    ok(target,'Unknown schema reference');
    return schemaErrors(target,value,path,depth+1);
  }
  if(schema.oneOf){
    const branches=schema.oneOf.map(branch=>schemaErrors(branch,value,path,depth+1));
    const matches=branches.filter(errors=>errors.length===0).length;
    return matches===1?[]:[path+' expected exactly one response variant, got '+matches+': '+branches.map(errors=>errors.slice(0,2).join(', ')).join(' | ')];
  }
  const errors:string[]=[];
  const types=typeof schema.type==='string'?[schema.type]:schema.type;
  const isType=(kind:string)=> {
    switch(kind){
      case 'null':return value===null;
      case 'object':return value!==null&&typeof value==='object'&&!Array.isArray(value);
      case 'array':return Array.isArray(value);
      case 'integer':return typeof value==='number'&&Number.isInteger(value);
      case 'number':return typeof value==='number'&&Number.isFinite(value);
      case 'string':return typeof value==='string';
      case 'boolean':return typeof value==='boolean';
      default:throw Error('Unmodeled response type '+kind);
    }
  };
  if(types&&!types.some(isType))return [path+' expected '+types.join(' or ')];
  if(Object.hasOwn(schema,'const')&&!Object.is(schema.const,value))errors.push(path+' const mismatch');
  if(schema.enum&&!schema.enum.some(candidate=>Object.is(candidate,value)))errors.push(path+' enum mismatch');
  if(typeof value==='number'){
    if(schema.minimum!==undefined&&value<schema.minimum)errors.push(path+' below minimum');
    if(schema.maximum!==undefined&&value>schema.maximum)errors.push(path+' above maximum');
  }
  if(typeof value==='string'){
    const length=[...value].length;
    if(schema.minLength!==undefined&&length<schema.minLength)errors.push(path+' too short');
    if(schema.maxLength!==undefined&&length>schema.maxLength)errors.push(path+' too long');
    if(schema.pattern&&!new RegExp(schema.pattern).test(value))errors.push(path+' pattern mismatch');
  }
  if(Array.isArray(value)){
    if(schema.maxItems!==undefined&&value.length>schema.maxItems)errors.push(path+' too many items');
    const item=schema.items;
    if(item)value.forEach((entry,index)=>errors.push(...schemaErrors(item,entry,path+'['+index+']',depth+1)));
  }else if(value!==null&&typeof value==='object'){
    const fields=value as Record<string,unknown>;
    for(const key of schema.required??[])if(!Object.hasOwn(fields,key))errors.push(path+'.'+key+' missing');
    for(const [key,entry] of Object.entries(fields)){
      const property=schema.properties?.[key];
      if(property)errors.push(...schemaErrors(property,entry,path+'.'+key,depth+1));
      else if(schema.additionalProperties===false)errors.push(path+'.'+key+' unexpected');
    }
  }
  return errors;
}
let validatedBodies=0;
function contractBody(method:string,path:string,status:number,body:unknown){
  const definition=operation(method,path).responses[String(status)];
  ok(definition,'Undocumented '+status+' '+method+' '+path);
  const schema=definition.content?.['application/json']?.schema;
  ok(schema,'No JSON response schema for '+method+' '+path+' '+status);
  deepStrictEqual(schemaErrors(schema,body),[],method+' '+path+' '+status+' response schema');
  validatedBodies++;
}
const methods = new Set(['get','post','put','patch','delete','head','options','route','all']);
const pathTemplate = (value: string) => value.replace(/:([A-Za-z][\w]*)/g, '{$1}');
const normalize = (method: string, path: string) => `${method.toUpperCase()} ${pathTemplate(path)}`;

/** Source-level operation inventory, not a route regex or a runtime schema change.
 * A new nonliteral route registration fails for explicit review. */
function implementedOperations(): string[] {
  const operations: string[] = [];
  for (const file of readdirSync(new URL('src/server/http/routes/', root)).filter(name => name.endsWith('.ts'))) {
    const text = read('src/server/http/routes/'+file);
    const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'app') {
        const method = node.expression.name.text;
        if(methods.has(method)) {
          const path = node.arguments[0];
          ok(path && ts.isStringLiteral(path),`Review dynamic or generic route registration in ${file}`);
          if(path.text.startsWith('/api/'))operations.push(normalize(method,path.text));
        }
      }
      ts.forEachChild(node,visit);
    }
    visit(source);
  }
  return [...new Set(operations)].sort();
}

function operation(method: string, path: string) {
  const result=spec.paths[path]?.[method.toLowerCase()];
  ok(result,`Missing operation ${method} ${path}`);
  return result;
}
async function reply(method:string,path:string,response:Response,status:number) {
  equal(response.status,status,`${method} ${path}`);
  ok(operation(method,path).responses[String(status)],`Undocumented ${status} ${method} ${path}`);
  equal(response.headers.get('cache-control'),'private, no-store');
  if(status===304||method==='HEAD') { equal(await response.text(),''); return undefined; }
  const text=await response.text();
  // Actual public response should not disclose the internal data/identity binding.
  doesNotMatch(text,/"(?:artifactKey|upstreamId|membershipEpoch|verifiedAccess)"\s*:/);
  const body=JSON.parse(text);contractBody(method,path,status,body);return body;
}
const repo='/api/repositories/{owner}/{name}', merge=repo+'/merges/{number}';

test('versioned API operation inventory and generated Postman files cannot silently drift',()=>{
  equal(spec.openapi,'3.1.0');
  const checkRefs = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if ('$ref' in value) {
      ok(typeof value.$ref === 'string' && value.$ref.startsWith('#/'), 'Use local schema references only');
      let target: unknown = spec;
      for (const part of value.$ref.slice(2).split('/')) {
        const key=part.replaceAll('~1','/').replaceAll('~0','~');
        ok(target && typeof target === 'object' && Object.hasOwn(target,key), 'Unresolved '+value.$ref);
        target=(target as Record<string,unknown>)[key];
      }
    }
    for (const nested of Object.values(value)) checkRefs(nested);
  };
  checkRefs(spec);
  const documented: string[]=[];
  const ids=new Set<string>();
  for(const [path,ops] of Object.entries(spec.paths))for(const [method,op] of Object.entries(ops)){
    if(!(method==='head'&&path==='/api/health'))documented.push(normalize(method,path));
    ok(!ids.has(op.operationId),`Duplicate operationId ${op.operationId}`);ids.add(op.operationId);
    const expected=[...path.matchAll(/\{([^}]+)\}/g)].map(m=>m[1]).sort();
    const actual=op.parameters.filter(p=>p.in==='path'&&p.required).map(p=>p.name).sort();
    deepStrictEqual(actual,expected,`${method} ${path} path parameters`);
    ok(op.responses['200']||op.responses['202'],`Missing success response ${path}`);
    ok(op['x-contract-coverage'],`Undeclared coverage ${path}`);
  }
  deepStrictEqual(documented.sort(),implementedOperations());
  execFileSync(process.execPath,[fileURLToPath(new URL('scripts/generate-postman.mjs',root)),'--check']);
  const smoke=JSON.parse(read('postman/repo-master-smoke.postman_collection.json'));
  const leaves=smoke.item.flatMap((folder:{item:unknown[]})=>folder.item);
  deepStrictEqual(leaves.map((item:{name:string})=>item.name).sort(),['headHealth','health','listRepositories']);
  for(const item of leaves) {
    ok(['GET','HEAD'].includes(item.request.method));
    ok(item.request.url.raw.startsWith('http://127.0.0.1:43119/api/'));
    equal(item.protocolProfileBehavior.followRedirects,false);
    equal(item.protocolProfileBehavior.disableCookies,true);
  }
  const env=JSON.parse(read('postman/local-fixture.postman_environment.json'));
  ok(env.values.every((entry:{value:string})=>entry.value===''),'No exported fixture values or session credentials');
  const fixture=JSON.parse(read('postman/repo-master-fixture.postman_collection.json'));
  const all=fixture.item.flatMap((folder:{item:unknown[]})=>folder.item);
  for(const item of all) {
    ok(item.request.url.raw.startsWith('http://127.0.0.1:43119/api/'));
    equal(item.protocolProfileBehavior.followRedirects,false);
    ok(item.event.some((e:{listen:string;script:{exec:string[]}})=>e.listen==='prerequest'&&e.script.exec.some(line=>line.includes('allowFixtureWork'))));
    if(item.request.method==='DELETE')ok(item.event.some((e:{listen:string;script:{exec:string[]}})=>e.listen==='prerequest'&&e.script.exec.some(line=>line.includes('allowFixtureCleanup'))));
  }
  deepStrictEqual(new Set([...leaves,...all].map(item=>item.name)),ids);
  // Byte-for-byte generation does not establish that the sandbox programs compile.
  // Exercise blank/armed environments and a non-loopback destination without sending requests.
  for (const item of [...leaves,...all]) {
    const prereq = item.event.find((event: {listen: string}) => event.listen === 'prerequest').script.exec.join('\n');
    for (const event of item.event) new Script(event.script.exec.join('\n'));
    const evaluate = (destination: string, work: boolean, cleanup: boolean) => {
      let skipped = false;
      const values: Record<string, string> = { owner: 'example', name: 'fixture', number: '1', revision: 'a'.repeat(40), repository: 'example/fixture', repositoryUrl: 'fixture', filePath:'src/index.ts', packagePath: 'src', id:'example' };
      const env:Record<string,string> = {allowFixtureWork: work?'local-disposable-only':'', allowFixtureCleanup:cleanup?'local-disposable-only':''};
      const pm = {request:{url:{toString:()=>destination}}, variables:{replaceIn:(input:string)=>input, get:(name:string)=>values[name]},environment:{get:(name:string)=>env[name]}, execution:{skipRequest(){skipped=true;}}};
      let thrown=false;
      try { runInNewContext(prereq,{pm},{timeout:250}); } catch { thrown=true; }
      return {skipped,thrown};
    };
    const local='http://127.0.0.1:43119/api/health';
    deepStrictEqual(evaluate('http://localhost.invalid/api/health',true,true),{skipped:true,thrown:true});
    deepStrictEqual(evaluate(local,false,false),{skipped:all.includes(item),thrown:false});
    deepStrictEqual(evaluate(local,true,false),{skipped:item.request.method==='DELETE',thrown:false});
    deepStrictEqual(evaluate(local,true,true),{skipped:false,thrown:false});
  }
});

/** Current paging refuses a stopped prefix, rather than falsely returning a
 * terminal page. Only a disposable tiny Git fixture and deterministic local
 * native stream control are used; the real application route handles it. */
async function verifyIncompletePackagePage(t:import('node:test').TestContext){
  const repoLocal=createMergeRepo(t,{'pkg/a.ts':'export const a=1;','pkg/b.ts':'export const b=2;','pkg/c.ts':'export const c=3;'});
  const directory=mkdtempSync(join(tmpdir(),'api-contract-tree-control-'));
  const program=join(directory,'git');
  writeFileSync(program,[
    '#!/bin/sh',
    'case " $* " in',
    "  *\" ls-tree -r --name-only --full-tree -z \"*) printf 'pkg/a.ts\\000'; exec /bin/sleep 8 ;;",
    'esac',
    'exec /usr/bin/git "$@"',
    '',
  ].join('\n'));
  chmodSync(program,0o700);
  const oldPath=process.env.PATH;
  const app=createApp({gitRoot:repoLocal.root,catalog:[repoLocal.repository([])],workspaceBudget:{...defaultWorkspaceBudget,timeMs:1000}});
  try{
    process.env.PATH=directory+(oldPath?delimiter+oldPath:'');
    const path='/api/repositories/acme/app/map/files?revision='+repoLocal.commits[0]+'&package=pkg&limit=2';
    const response=await app.inject(path);
    equal(response.statusCode,503);
    deepStrictEqual(response.json(),{error:'The package file listing did not finish. Try again.'});
    equal(response.headers['x-repository-access'],undefined);
    equal(response.headers['retry-after'],undefined);
    contractBody('GET',repo+'/map/files',503,response.json());
  }finally{
    if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath;
    await app.close();rmSync(directory,{recursive:true,force:true});
  }
}
async function verifyAdmissionResponseShapes(){
  const store=openStore(':memory:',[]);
  const app=createApp({store,visitors:store,limits:{chatPerMinute:1,now:()=>0,stateLimits:{keys:3}}});
  try{
    const a=newVisitorId(),b=newVisitorId();
    const submit=(remoteAddress:string,visitor:string)=>app.inject({method:'POST',url:'/api/chat',remoteAddress,headers:{cookie:visitorCookieName+'='+visitor},payload:{repository:'example/disposable',question:'local check'}});
    equal((await submit('127.0.0.1',a)).statusCode,404);
    const personal=await submit('127.0.0.1',b);
    equal(personal.statusCode,429);
    deepStrictEqual(personal.json(),{error:'Too many questions from your address.',retryAfterSeconds:60});
    equal(personal.headers['retry-after'],'60');
    contractBody('POST','/api/chat',429,personal.json());
    const shared=await submit('127.0.0.2',b);
    equal(shared.statusCode,429);
    deepStrictEqual(shared.json(),{error:'Requests are temporarily limited. Try again shortly.',retryAfterSeconds:60});
    equal(shared.headers['retry-after'],'60');
    contractBody('POST','/api/chat',429,shared.json());
    // Other existing rate-limit errors have only the error envelope.
    equal(schemaErrors(spec.components.schemas.AdmissionError,{error:'Other limit'}).length>0,true);
  }finally{await app.close();store.close();}
}
async function verifyOverviewPressure(t:import('node:test').TestContext){
  const repoLocal=createMergeRepo(t,{'src/a.ts':'export function a(){return 1;}\n'},{'src/a.ts':'export function a(){return 2;}\n'});
  const fake=await startFakeSie();
  fake.chatContent=fakeOverview(['src/a.ts']);
  const store=openStore(':memory:',[]);
  const key=process.env.SIE_API_KEY;
  process.env.SIE_API_KEY='local-contract-fixture-only';
  const app=createApp({gitRoot:repoLocal.root,catalog:[repoLocal.repository([[7,0,1]])],graph:store.graph,
    summaries:createSummaryService({store:store.summaries,usage:store.sieUsage,sie:{baseUrl:fake.url,usage:store.sieUsage},budget:{inputTokens:100000,outputTokens:10000}}),
    limits:{overviewPerDay:1,stateLimits:{keys:1}}});
  try{
    const url='/api/repositories/acme/app/merges/7/overview/summary';
    const visit=(method:'GET'|'POST',remoteAddress:string)=>app.inject({method,url,remoteAddress});
    const first=await visit('POST','127.0.0.1');equal(first.statusCode,200);equal(first.json().state,'ready');
    contractBody('POST',merge+'/overview/summary',200,first.json());
    const shared=await visit('POST','127.0.0.2');equal(shared.statusCode,200);
    equal(shared.json().state,'fallback');equal(shared.json().reason,'unavailable');
    contractBody('POST',merge+'/overview/summary',200,shared.json());
    const cached=await visit('GET','127.0.0.2');equal(cached.statusCode,200);equal(cached.json().state,'ready');equal(cached.json().cached,true);
    contractBody('GET',merge+'/overview/summary',200,cached.json());
    const personal=await visit('POST','127.0.0.1');equal(personal.statusCode,200);
    equal(personal.json().state,'fallback');equal(personal.json().reason,'visitor-cap');
    contractBody('POST',merge+'/overview/summary',200,personal.json());
    equal(fake.calls.length,1,'Shared pressure and personal cap must not invoke the local provider stand-in');
  }finally{
    if(key===undefined)delete process.env.SIE_API_KEY;else process.env.SIE_API_KEY=key;
    await app.close();store.close();await fake.close();
  }
}

/** Reuse the existing genuine local Git + strict access + SQLite fixture, with
 * external metadata/provider network denied. These assertions are independent
 * real endpoint behavior, not a claim of full JSON Schema validation. */
test('strict local HTTP API matches the documented core import, readiness, report and authorization contracts', async t=>{
  const originalKey=process.env.SIE_API_KEY;
  delete process.env.SIE_API_KEY;
  t.after(()=>{if(originalKey!==undefined)process.env.SIE_API_KEY=originalKey;else delete process.env.SIE_API_KEY;});
  await verifyIncompletePackagePage(t);
  await verifyAdmissionResponseShapes();
  await verifyOverviewPressure(t);
  const f=await savedAccessFixture(t);
  for (const [path, ops] of Object.entries(spec.paths)) {
    const registeredPath=path.replace(/\{([^}]+)\}/g, ':$1');
    for (const method of Object.keys(ops)) {
      ok(f.app.hasRoute({method:method.toUpperCase() as 'GET'|'POST'|'HEAD'|'DELETE',url:registeredPath}),
        'Unregistered strict application operation: '+method+' '+path);
    }
  }
  const {owner,stranger}=f.visitor;
  for(const method of ['GET','HEAD'] as const){
    const response=await fetch(f.origin+'/api/health',{method});
    equal(response.headers.get('set-cookie'),null);
    const body=await reply(method,'/api/health',response,200);
    if(method==='GET')deepStrictEqual(body,{status:'ok'});
  }
  deepStrictEqual(await reply('GET','/api/repositories',await f.request(stranger,collection),200),{repositories:[],savedAddresses:[]});
  const noAccess=await f.request(stranger,workspace+'/merges');
  await reply('GET',repo+'/merges',noAccess,404);
  const retired=await f.request(owner,workspace+'/merges');
  equal(retired.headers.get('x-repository-access'),'reopen');
  await reply('GET',repo+'/merges',retired,409);
  equal(f.anonymous.calls.length,0);
  await reply('POST','/api/repositories',await f.post(owner,collection,{url:'invalid'}),400);
  const receipt=await reply('POST','/api/repositories',await f.post(owner,collection,{url:repositoryUrl,reimport:true}),202);
  ok(receipt.repository&&typeof receipt.repository.status==='string');
  ok(await f.worker.runOnce());
  const grant=await f.post(owner,access,{});
  ok(grant.headers.get('x-repository-scope'));
  deepStrictEqual(await reply('POST',repo+'/access',grant,200),{state:'verified'});
  const listed=await reply('GET','/api/repositories',await f.request(owner,collection),200);
  equal(listed.repositories[0].headRevision,f.head);
  const history=await reply('GET',repo+'/merges',await f.request(owner,workspace+'/merges?limit=10'),200);
  deepStrictEqual(history.merges.map((m:{number:number,before:string,landed:string})=>[m.number,m.before,m.landed]),[[7,f.before,f.head]]);
  const chosen=await reply('GET',merge,await f.request(owner,pull),200);
  equal(chosen.merge.number,7);
  const inventory=await reply('GET',merge+'/inventory',await f.request(owner,pull+'/inventory'),200);
  equal(inventory.state,'available');
  deepStrictEqual(inventory.comparison,{before:f.before,landed:f.head});
  const tree=await reply('GET',repo+'/tree',await f.request(owner,workspace+'/tree?revision='+f.head+'&path=src&limit=1'),200);
  equal(tree.revision,f.head);equal(tree.total,2);equal(tree.entries.length,1);equal(tree.nextOffset,1);
  const pagePath=workspace+'/map/files?revision='+f.head+'&package=src&limit=1';
  const packageMap=await reply('GET',repo+'/map',await f.request(owner,workspace+'/map?revision='+f.head),200);
  equal(packageMap.revision,f.head);
  const firstPage=await reply('GET',repo+'/map/files',await f.request(owner,pagePath),200);
  deepStrictEqual(firstPage,{repository:'acme/widgets',revision:f.head,package:'src',files:['src/main.ts'],offset:0,nextOffset:1});
  const lastPage=await reply('GET',repo+'/map/files',await f.request(owner,pagePath+'&offset=1'),200);
  deepStrictEqual(lastPage,{repository:'acme/widgets',revision:f.head,package:'src',files:['src/value.ts'],offset:1,nextOffset:null});
  await reply('GET',repo+'/map/files',await f.request(owner,pagePath+'&offset=-1'),400);
  const headMap=await f.request(owner,pagePath,{method:'HEAD'});
  equal(headMap.status,200);equal(await headMap.text(),'');ok(headMap.headers.get('x-repository-scope'));
  const source=workspace+'/source?revision='+f.head+'&path=src%2Fvalue.ts';
  const code=await reply('GET',repo+'/source',await f.request(owner,source+'&start=2&end=2'),200);
  deepStrictEqual(code.lines,[{number:2,text:'  return 2;'}]);
  await reply('GET',repo+'/source',await f.request(owner,source+'&start=0&end=1'),400);
  await reply('GET',repo+'/source',await f.request(owner,workspace+'/source?revision='+f.head+'&path=missing.ts&start=1&end=1'),404);
  const diff=await reply('GET',merge+'/files',await f.request(owner,pull+'/files?path=src%2Fvalue.ts'),200);
  equal(diff.state,'available');deepStrictEqual(diff.comparison,inventory.comparison);ok(diff.hunks.length>0);
  await reply('GET',merge+'/files',await f.request(owner,pull+'/files?path=src%2Fmain.ts'),404);
  const impact=await reply('GET',merge+'/impact',await f.request(owner,pull+'/impact?depth=2'),200);
  equal(impact.state,'available');deepStrictEqual(impact.comparison,inventory.comparison);ok(Array.isArray(impact.coverage.limits));
  await reply('GET',merge+'/impact',await f.request(owner,pull+'/impact?depth=6'),400);
  const status=await reply('GET',merge+'/status',await f.request(owner,pull+'/status'),200);
  ok(['inventory-ready','indexing','indexed','partial','failed'].includes(status.status));
  const overview=await reply('GET',merge+'/overview',await f.request(owner,pull+'/overview'),200);
  equal(overview.state,'available');deepStrictEqual(overview.comparison,inventory.comparison);
  for(const method of ['GET','POST'] as const){
    const summary=await reply(method,merge+'/overview/summary',await f.request(owner,pull+'/overview/summary',{method}),200);
    equal(summary.state,'fallback');
  }
  const viewResponse=await f.request(owner,pull+'/view');
  const tag=viewResponse.headers.get('etag');ok(tag);
  const view=await reply('GET',merge+'/view',viewResponse,200);
  equal(view.state,'available');equal(view.impact.state,'available');ok(view.summary.state!=='ready');
  await reply('GET',merge+'/view',await f.request(owner,pull+'/view',{headers:{'if-none-match':tag}}),304);
  const strangerView=await f.request(stranger,pull+'/view',{headers:{'if-none-match':tag}});
  await reply('GET',merge+'/view',strangerView,404);
  f.advance();
  const expired=await f.request(owner,pull+'/view',{headers:{'if-none-match':tag}});
  equal(expired.headers.get('x-repository-access'),'verify');ok(expired.headers.get('retry-after'));equal(expired.headers.get('etag'),null);
  await reply('GET',merge+'/view',expired,503);
  equal(f.standard.calls.length,0);
  const deniedHead=await f.request(owner,pagePath,{method:'HEAD'});
  equal(deniedHead.status,503);equal(await deniedHead.text(),'');equal(deniedHead.headers.get('x-repository-access'),'verify');
  ok(!f.app.hasRoute({method:'OPTIONS',url:'/api/health'}),'No public OPTIONS route');
  ok(validatedBodies>=35,'Representative real response bodies validated against the current schema subset');
});

test('the standalone smoke fixture exposes only liveness and an anonymous empty collection',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'repo-master-smoke-contract-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const fixture=await startApiSmokeFixture(0,dir);
  try {
    for(const method of ['GET','HEAD']) {
      const response=await fetch(fixture.origin+'/api/health',{method,redirect:'error'});
      equal(response.status,200);equal(response.headers.get('set-cookie'),null);
      if(method==='HEAD')equal(await response.text(),'');else {const body=await response.json();deepStrictEqual(body,{status:'ok'});contractBody('GET','/api/health',200,body);}
    }
    const list=await fetch(fixture.origin+'/api/repositories',{redirect:'error'});
    equal(list.status,200);const listBody=await list.json();deepStrictEqual(listBody,{repositories:[],savedAddresses:[]});contractBody('GET','/api/repositories',200,listBody);
    for(const [method,path] of [['POST','/api/chat'],['POST','/api/repositories'],['GET','/api/repositories/example/fixture/merges/1/view'],['OPTIONS','/api/health']]) {
      const response=await fetch(fixture.origin+path,{method,redirect:'error'});
      equal(response.status,404);deepStrictEqual(await response.json(),{error:'Unknown smoke fixture route.'});
    }
  } finally {await fixture.close();}
  await fixture.close();
  deepStrictEqual(readdirSync(dir),[]);
  console.log('Validated actual JSON response bodies:',validatedBodies);
});
