import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const fixtureOrigin = 'http://127.0.0.1:43119';
const collectionSchema = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const variables = ['owner','name','number','revision','repository','repositoryUrl','filePath','packagePath','id'];
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const script = (listen, exec) => ({ listen, script:{ type:'text/javascript', exec } });
const fixedHost = [
  'const destination = pm.variables.replaceIn(pm.request.url.toString());',
  'if (!destination.startsWith("http://127.0.0.1:43119/api/") || typeof pm.execution.skipRequest !== "function") {',
  '  if (typeof pm.execution.skipRequest === "function") pm.execution.skipRequest();',
  '  throw new Error("Use only the disposable loopback fixture with a runner supporting skipRequest.");',
  '}',
];
function makeRequest(path, method, operation, mode) {
  const setup = operation['x-postman'];
  const suffix = path.replaceAll(/\{([^}]+)\}/g, '{{$1}}');
  const params = Object.entries(setup.query).map(([key,value]) => ({key, value}));
  const raw = fixtureOrigin + suffix + (params.length ? '?' + params.map(({key,value}) => `${key}=${value}`).join('&') : '');
  const req = { method:method.toUpperCase(), header:[{key:'Accept',value:'application/json'}], url:{ raw, protocol:'http',host:['127','0','0','1'],port:'43119',path:suffix.slice(1).split('/'),...(params.length ? {query:params} : {}) }, description:operation.description };
  if (setup.requestBody) {
    req.header.push({key:'Content-Type',value:'application/json'});
    // The PR number is a number in the API, not a quoted string in the body.
    req.body={mode:'raw',raw:JSON.stringify(setup.requestBody,null,2).replaceAll('"{{number}}"','{{number}}'),options:{raw:{language:'json'}}};
  }
  const event=[];
  const prereq=[...fixedHost];
  if (mode !== 'smoke') {
    prereq.push('if (pm.environment.get("allowFixtureWork") !== "local-disposable-only") pm.execution.skipRequest();');
    if(setup.mode==='cleanup') prereq.push('if (pm.environment.get("allowFixtureCleanup") !== "local-disposable-only") pm.execution.skipRequest();');
    const required=[...new Set([...`${raw}\n${req.body?.raw??''}`.matchAll(/\{\{([^}]+)\}\}/g)].map(m=>m[1]))];
    for(const name of required) prereq.push(`if (!String(pm.variables.get(${JSON.stringify(name)}) ?? "").trim()) pm.execution.skipRequest();`);
    // Variables must be valid before sending. The loopback origin is literal
    // and redirects disabled even if a malformed variable is injected.
    if(required.includes('number')) prereq.push('if (!/^[1-9]\\d*$/.test(String(pm.variables.get("number")))) pm.execution.skipRequest();');
    if(required.includes('revision')) prereq.push('if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(pm.variables.get("revision")))) pm.execution.skipRequest();');
    if(required.includes('owner')) prereq.push('if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(String(pm.variables.get("owner")))) pm.execution.skipRequest();');
    if(required.includes('name')) prereq.push('if (!/^[A-Za-z0-9._-]{1,100}$/.test(String(pm.variables.get("name")))) pm.execution.skipRequest();');
  }
  event.push(script('prerequest',prereq));
  const tests=[`pm.test("HTTP ${setup.expectedStatus}", () => pm.response.to.have.status(${setup.expectedStatus}));`];
  if(method==='head') tests.push('pm.test("HEAD contains no body", () => pm.expect(pm.response.text()).to.equal(""));');
  else if(operation.operationId==='health') tests.push('pm.test("Liveness only", () => pm.expect(pm.response.json()).to.deep.equal({status:"ok"}));');
  else if(operation.operationId==='listRepositories') {
    tests.push('pm.test("Collection envelope", () => pm.expect(pm.response.json().repositories).to.be.an("array"));');
    if(mode==='smoke') tests.push('pm.test("Disposable empty collection", () => pm.expect(pm.response.json()).to.deep.equal({repositories:[],savedAddresses:[]}));');
  } else if(operation.operationId==='verifyRepository') tests.push('pm.test("Verification receipt", () => pm.expect(pm.response.json()).to.deep.equal({state:"verified"}));');
  else if(setup.expectedStatus===202) tests.push('pm.test("Accepted repository receipt", () => pm.expect(pm.response.json().repository).to.be.an("object"));');
  else tests.push('pm.test("JSON response", () => pm.expect(pm.response.json()).to.be.an("object"));');
  if(operation.operationId==='health'||operation.operationId==='headHealth') tests.push('pm.test("No visitor cookie from liveness", () => pm.expect(pm.response.headers.has("Set-Cookie")).to.equal(false));');
  event.push(script('test',tests));
  return {name:operation.operationId, event, protocolProfileBehavior:{followRedirects:false,disableCookies:mode==='smoke'}, request:req, response:[]};
}
function collect(spec,mode) {
  const folders=new Map();
  for(const [path,methods] of Object.entries(spec.paths)) for(const [method,op] of Object.entries(methods)) {
    const role=op['x-postman'].mode;
    if(mode==='smoke' && role!=='smoke') continue;
    if(mode==='fixture' && role==='smoke' && op.operationId!=='listRepositories') continue;
    const folder=op['x-postman'].folder;
    if(!folders.has(folder))folders.set(folder,[]);
    folders.get(folder).push(makeRequest(path,method,op,mode));
  }
  return {info:{name:mode==='smoke'?'Repo Master - local smoke':'Repo Master - optional fixture operations',description:mode==='smoke'?'Three safe, local-only requests for a freshly started disposable fixture.':'Manual requests for a separately prepared disposable test workspace. Opt-in is required; do not treat a skipped request or a 200 pending report as end-to-end success.',schema:collectionSchema}, item:[...folders].map(([name,item])=>({name,item})), protocolProfileBehavior:{followRedirects:false}};
}
export function buildPostman(spec) {
  return {'postman/repo-master-smoke.postman_collection.json':collect(spec,'smoke'),
    'postman/repo-master-fixture.postman_collection.json':collect(spec,'fixture'),
    'postman/local-fixture.postman_environment.json':{name:'Repo Master - disposable local fixture',values:[{key:'allowFixtureWork',value:'',enabled:true,type:'default'},{key:'allowFixtureCleanup',value:'',enabled:true,type:'default'},...variables.map(key=>({key,value:'',enabled:true,type:'default'}))],_postman_variable_scope:'environment'}};
}
export function renderPostman(spec){return Object.fromEntries(Object.entries(buildPostman(spec)).map(([name,value])=>[name,json(value)]));}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const spec=JSON.parse(readFileSync(new URL('../docs/api/openapi.json',import.meta.url),'utf8'));
  const output=renderPostman(spec);
  const check=process.argv.includes('--check');
  for(const [name,content] of Object.entries(output)){
    const target=new URL('../'+name,import.meta.url);
    if(check){if(readFileSync(target,'utf8')!==content)throw new Error(`Regenerate ${name} from the API contract`);}
    else writeFileSync(fileURLToPath(target),content,{mode:0o600});
  }
}
