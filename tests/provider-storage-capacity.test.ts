import { test,type TestContext } from 'node:test';
import { deepStrictEqual,equal,ok,rejects,throws } from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/server/store/index.ts';
import { enableStorageCapacity,StorageCapacityError } from '../src/server/capacity/index.ts';
import { callSie,chatCompletion } from '../src/server/sie/index.ts';
import { createSummaryService } from '../src/server/summary/index.ts';
import { embedItems } from '../src/server/embeddings/client.ts';
import { checkSafety,redact,routeMessage } from '../src/server/chat/screen.ts';

const G=1024n**3n,device='provider-fixture';
function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'repo-provider-capacity-'));
  const databasePath=join(root,'db.sqlite');
  const store=openStore(databasePath,[]);
  let freeBytes=24n*G;
  const reset=enableStorageCapacity({store,databasePath,gitRoot:join(root,'git'),
    probe:()=>({device,freeBytes,totalBytes:64n*G,freeInodes:100_000n,totalInodes:100_000n}),
    identity:{hostId:'a'.repeat(64),bootId:'00000000-0000-4000-8000-000000000001'},
  });
  const saved=process.env.SIE_API_KEY;process.env.SIE_API_KEY='fixture-key';
  t.after(()=>{
    reset();
    if(saved===undefined)delete process.env.SIE_API_KEY;else process.env.SIE_API_KEY=saved;
    store.close();rmSync(root,{recursive:true,force:true});
  });
  return {store,databasePath,low(){freeBytes=12n*G;},high(){freeBytes=24n*G;},
    reserved:()=>store.getStorageCapacity(device)};
}
const empty={bytes:0n,inodes:0n};
const json=(body:object,status=200)=>new Response(JSON.stringify(body),{status});

test('low capacity blocks hosted chat, scoring and screening before any fake send',async t=>{
  const f=setup(t);f.low();
  let calls=0;
  const fetch:typeof globalThis.fetch=async()=>{calls++;throw new Error('Unexpected provider send');};
  equal((await callSie('score','fixture',{}, {fetch})).status,'unavailable');
  equal((await chatCompletion({messages:[{role:'user',content:'Explain the code'}]},{fetch})).status,'unavailable');
  equal(await routeMessage('Explain the repository architecture and its execution flow',{fetch,cache:f.store.sieCache}),'repository');
  equal((await checkSafety('Explain the repository architecture and its execution flow',{fetch,cache:f.store.sieCache})).safe,true);
  equal(await redact('Contact developer@example.test',{fetch,cache:f.store.sieCache}),'Contact [email]');
  equal(calls,0);deepStrictEqual(f.reserved(),empty);
});

test('capacity is checked again before a provider retry; no retry after loss',async t=>{
  const f=setup(t);let calls=0;
  const fetch:typeof globalThis.fetch=async()=>{calls++;ok(f.reserved().bytes>0n);return json({},503);};
  const result=await callSie('score','fixture',{}, {fetch,sleep:async()=>f.low()});
  equal(result.status,'unavailable');
  equal(calls,1);deepStrictEqual(f.reserved(),empty);
});

test('summary reserves storage before the visitor charge and through actual persistence; cached read stays available',async t=>{
  const f=setup(t);let calls=0,charges=0;
  const reply={summary:'The module was updated.',facts:[
    {title:'Improve behavior',line:'The implementation changed.',paths:['src/value.ts']},
    {title:'Keep callers',line:'The original signature remains.',paths:['src/value.ts']},
  ],risk:{level:'low',reasons:['Small change']},downstream:[]};
  const fetch:typeof globalThis.fetch=async()=>{calls++;ok(f.reserved().bytes>0n);return json({choices:[{message:{content:JSON.stringify(reply)}}]});};
  const original=f.store.summaries;
  const service=createSummaryService({store:{
      ...original,put(...args){ok(f.reserved().bytes>0n,'reservation must survive provider response and SQL write');original.put(...args);},
    },usage:{usageToday:()=>({inputTokens:0,outputTokens:0})},model:'fixture',budget:{inputTokens:10000,outputTokens:10000},sie:{fetch},
  });
  const request={repository:'acme/widgets',merge:1,before:'abc',landed:'def',prepare:async()=>({paths:new Set(['src/value.ts']),prompt:'Show change',system:'Describe it'}),takeVisitorCap:()=>{charges++;return undefined;}};
  f.low();
  await rejects(service.summarize(request),StorageCapacityError);
  equal(calls,0);equal(charges,0);
  f.high();
  const generated=await service.summarize(request);
  equal(generated.state,'ready');equal(calls,1);equal(charges,1);deepStrictEqual(f.reserved(),empty);
  f.low();
  const cached=await service.summarize(request);
  ok(cached.state==='ready'&&cached.cached);
  equal(calls,1);equal(charges,1);deepStrictEqual(f.reserved(),empty);
});

test('provider result arriving after reserve loss is not persisted or retried',async t=>{
  const f=setup(t);let sends=0;
  const fetch:typeof globalThis.fetch=async()=>{
    sends++;ok(f.reserved().bytes>0n);f.low();
    return json({items:[{dense:[1,0],sparse:{indices:[2],values:[1]}}]});
  };
  const items=[{hash:'vector-fixture',text:'source text'}],settings={model:'fixture',batchSize:1,fetch};
  await rejects(embedItems(f.store.embeddings,'code',items,settings),StorageCapacityError);
  equal(sends,1);
  equal(f.store.embeddings.getVectors('fixture',['vector-fixture']).size,0);
  deepStrictEqual(f.reserved(),empty);
  const query=await embedItems(f.store.embeddings,'query',items,settings);
  equal(query.status,'unavailable');equal(sends,1);
  f.high();
  const recovered=await embedItems(f.store.embeddings,'code',items,{...settings,fetch:async()=>json({
    items:[{dense:[1,0],sparse:{indices:[2],values:[1]}}]
  })});
  equal(recovered.status,'ok');equal(f.store.embeddings.getVectors('fixture',['vector-fixture']).size,1);
  deepStrictEqual(f.reserved(),empty);
});

test('oversized provider body is bounded and cancelled before publication',async t=>{
  const f=setup(t);let cancelled=false;
  const fetch:typeof globalThis.fetch=async()=>new Response(new ReadableStream<Uint8Array>({
    start(controller){controller.enqueue(new Uint8Array(300*1024));},
    cancel(){cancelled=true;},
  }));
  const result=await callSie('extract','fixture',{}, {fetch});
  equal(result.status,'unavailable');equal(cancelled,true);deepStrictEqual(f.reserved(),empty);
});

test('low capacity leaves cached view readable without issuing LRU touch and declines new cache growth',t=>{
  const f=setup(t);
  const key={repository:'acme/widgets',merge:1,before:'abc',landed:'def'};
  f.store.viewCache.put(key,'{"ready":true}',1000);
  f.low();
  equal(f.store.viewCache.get(key,2000),'{"ready":true}');
  throws(()=>f.store.viewCache.put({...key,merge:2},'{}',2000),StorageCapacityError);
  const db=new DatabaseSync(f.databasePath,{readOnly:true});
  try{
    equal(db.prepare('SELECT used_at FROM merge_views WHERE merge_number=1').get()?.used_at,1000);
    equal(db.prepare('SELECT count(*) AS n FROM merge_views').get()?.n,1);
  }finally{db.close();}
});
