import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { FramedMetadataReader, structuralBatchLimits, type MetadataRequest, type MetadataFrameRole, type RawMetadataExchange, type RawMetadataFrame, type RawMetadataFrameTerminal } from '../src/server/structural/index.ts';

const request = (width: 40 | 64, type: 'tree' | 'commit' = 'tree'): MetadataRequest => ({ oid: 'ab'.repeat(width / 2), type });
type Change = {
  info?: (b: Buffer) => Buffer; body?: (b: Buffer) => Buffer;
  chunk?: number; terminal?: (t: RawMetadataFrameTerminal) => RawMetadataFrameTerminal;
  afterChunk?: (role: MetadataFrameRole, n: number) => void; missingFinish?: MetadataFrameRole;
};
function fake(payload: Buffer, changes: Change = {}) {
  const calls: [MetadataFrameRole, MetadataRequest][] = [];
  const finishes: MetadataFrameRole[] = [], drains: MetadataFrameRole[] = [];
  const exchange: RawMetadataExchange = {
    async open(role, req) {
      calls.push([role, req]);
      const header = Buffer.from(req.oid + ' ' + req.type + ' ' + payload.length + '\n');
      const raw = role === 'info' ? (changes.info?.(header) ?? header) : Buffer.concat([header, payload, Buffer.from('\n')]);
      const frame = role === 'body' ? changes.body?.(raw) ?? raw : raw;
      let consumed = 0, closed = false;
      const handle: RawMetadataFrame = {
        chunks: (async function* () {
          for (let i = 0, n = 0; i < frame.length; i += changes.chunk ?? 11) {
            const b = frame.subarray(i, i + (changes.chunk ?? 11));
            consumed += b.length; yield b; changes.afterChunk?.(role, ++n);
          }
        })(),
        async finish() {
          ok(!closed); equal(consumed, frame.length); closed = true; finishes.push(role);
          const t = { role, oid: req.oid, frameBytes: consumed, exactEnd: true as const, drained: true as const };
          return changes.terminal?.(t) ?? t;
        },
        async abortAndDrain() { drains.push(role); closed = true; },
      };
      return role === changes.missingFinish ? { ...handle, finish: undefined } as unknown as RawMetadataFrame : handle;
    },
  };
  return { exchange, calls, finishes, drains };
}
async function collect(reader: FramedMetadataReader, req: MetadataRequest, signal?: AbortSignal): Promise<Buffer> {
  const header = await reader.header(req, signal), body = await reader.body(header, signal);
  const chunks: Buffer[] = [];
  try {
    for await (const part of body.chunks) { ok(part.byteLength <= structuralBatchLimits.chunkBytes); chunks.push(Buffer.from(part)); }
    deepEqual(await body.finish(), { ...header, exactFrame: true, drained: true });
    return Buffer.concat(chunks);
  } catch (e) { await body.abortAndDrain(); throw e; }
}
for (const width of [40, 64] as const) test('framed metadata split raw SHA-' + width + ' hex replies and bounded payload', async () => {
  const payload = Buffer.from([0,1,255,10,0,127,10]), req = request(width);
  const f = fake(payload, { chunk: 1 }), r = new FramedMetadataReader(width, f.exchange);
  deepEqual(await collect(r,req),payload);
  deepEqual(await collect(r,request(width,'commit')),payload);
  deepEqual(f.calls.map(([role])=>role),['info','body','info','body']);
  deepEqual(f.finishes,['info','body','info','body']); deepEqual(f.drains,[]);
});
test('framed reader accepts exact zero-byte metadata body with only trailer',async()=>{
  const f=fake(Buffer.alloc(0)),r=new FramedMetadataReader(40,f.exchange);
  deepEqual(await collect(r,request(40)),Buffer.alloc(0));deepEqual(f.finishes,['info','body']);deepEqual(f.drains,[]);
});
test('framed reader rejects non-metadata or malformed requests before exchange',async()=>{
  const f=fake(Buffer.alloc(1)), r=new FramedMetadataReader(40,f.exchange);
  for(const req of [{oid:'0'.repeat(40),type:'tree'},{oid:'a'.repeat(39),type:'tree'},{oid:'a'.repeat(40),type:'blob'}]) {
    await rejects(r.header(req as MetadataRequest),/identity\/type denied/);
  }
  equal(f.calls.length,0);deepEqual(await collect(r,request(40)),Buffer.alloc(1));
});
test('framed reader rejects noncanonical foreign wrong-type truncated or extra info frames and drains',async()=>{
  const req=request(40),payload=Buffer.alloc(2);
  const corrupt=[(b:Buffer)=>Buffer.from(req.oid+' missing\n'),(b:Buffer)=>Buffer.from(b.toString().replace('tree','blob')),
    (b:Buffer)=>Buffer.from(b.toString().replace(' 2\n',' 02\n')),(b:Buffer)=>Buffer.from(req.oid+' tree 9007199254740992\n'),
    (b:Buffer)=>b.subarray(0,-1),(b:Buffer)=>Buffer.concat([b,Buffer.from('surplus')]),(b:Buffer)=>Buffer.from('f'.repeat(150)+'\n'),
    (b:Buffer)=>Buffer.from('f'+b.toString().slice(1))];
  for(const change of corrupt){
    const f=fake(payload,{info:change}),r=new FramedMetadataReader(40,f.exchange);
    await rejects(r.header(req));deepEqual(f.calls.map(([role])=>role),['info']);
    deepEqual(f.drains,['info']);deepEqual(f.finishes,[]);await rejects(r.header(req),/busy or poisoned/);
  }
});
test('framed reader binds body strictly to one pending info without opening mismatched body',async()=>{
  const f=fake(Buffer.alloc(2)),r=new FramedMetadataReader(40,f.exchange),req=request(40);
  await rejects(r.body({...req,bytes:2}),/without pending info/);const h=await r.header(req);
  await rejects(r.header(req),/busy or poisoned/);await rejects(r.body({...h,bytes:3}),/does not match/);
  deepEqual(f.calls.map(([role])=>role),['info']);deepEqual(f.finishes,['info']);deepEqual(f.drains,[]);
  await rejects(r.header(req),/busy or poisoned/);
});
test('framed reader validates duplicate body header length type and identity before streaming',async()=>{
  const req=request(40),payload=Buffer.alloc(2);
  const corrupt=[(b:Buffer)=>Buffer.from(b.toString('latin1').replace(' tree ',' commit '),'latin1'),
    (b:Buffer)=>Buffer.from(b.toString('latin1').replace(' 2\n',' 3\n'),'latin1'),(b:Buffer)=>Buffer.concat([Buffer.from('f'),b.subarray(1)])];
  for(const body of corrupt){
    const f=fake(payload,{body}),r=new FramedMetadataReader(40,f.exchange),h=await r.header(req);
    await rejects(r.body(h));deepEqual(f.finishes,['info']);deepEqual(f.drains,['body']);
    await rejects(r.header(req),/busy or poisoned/);
  }
});
test('framed reader rejects truncated body, wrong trailer and surplus, drains once',async()=>{
  const req=request(40),payload=Buffer.from('xyz');
  const corrupt=[(b:Buffer)=>b.subarray(0,-2),(b:Buffer)=>Buffer.concat([b.subarray(0,-1),Buffer.from([0])]),(b:Buffer)=>Buffer.concat([b,Buffer.from([10])])];
  for(const body of corrupt){
    const f=fake(payload,{body}),r=new FramedMetadataReader(40,f.exchange);
    await rejects(collect(r,req));deepEqual(f.finishes,['info']);deepEqual(f.drains,['body']);await rejects(r.header(req),/busy or poisoned/);
  }
});
test('framed reader rejects oversized raw chunk and drains before accepting body',async()=>{
  const req=request(40),f=fake(Buffer.alloc(structuralBatchLimits.chunkBytes+1024),{chunk:structuralBatchLimits.chunkBytes+1});
  const r=new FramedMetadataReader(40,f.exchange),h=await r.header(req);await rejects(r.body(h),/raw frame chunk bound/);
  deepEqual(f.finishes,['info']);deepEqual(f.drains,['body']);
});
test('framed reader early iterator release poisons and exactly once drains',async()=>{
  const req=request(40),f=fake(Buffer.alloc(30),{chunk:1}),r=new FramedMetadataReader(40,f.exchange),h=await r.header(req),b=await r.body(h);
  for await (const part of b.chunks){ok(part.length>0);break;}
  await b.abortAndDrain();await rejects(b.finish(),/not fully consumed/);deepEqual(f.drains,['body']);deepEqual(f.finishes,['info']);
  await rejects(r.header(req),/busy or poisoned/);
});
test('framed reader AbortSignal during body drains without certifying',async()=>{
  const req=request(40),ac=new AbortController();const f=fake(Buffer.alloc(100),{chunk:4,afterChunk:(role,n)=>{if(role==='body'&&n===20)ac.abort();}});
  const r=new FramedMetadataReader(40,f.exchange);await rejects(collect(r,req,ac.signal));
  deepEqual(f.finishes,['info']);deepEqual(f.drains,['body']);await rejects(r.header(req),/busy or poisoned/);
});
test('framed reader missing terminal on acquired reply drains exact handle',async()=>{
  for (const missingFinish of ['info','body'] as const){
    const f=fake(Buffer.alloc(2),{missingFinish}),r=new FramedMetadataReader(40,f.exchange);
    await rejects(collect(r,request(40)),/missing owned metadata frame/);deepEqual(f.drains,[missingFinish]);
    deepEqual(f.finishes,missingFinish==='info'?[]:['info']);
  }
});
test('framed reader incorrect terminal cannot certify complete frame',async()=>{
  const f=fake(Buffer.from('xyz'),{terminal:t=>t.role==='body'?{...t,frameBytes:t.frameBytes+1}:t});
  const r=new FramedMetadataReader(40,f.exchange);
  await rejects(collect(r,request(40)),/terminal mismatch/);deepEqual(f.drains,['body']);deepEqual(f.finishes,['info','body']);
  await rejects(r.header(request(40)),/busy or poisoned/);
});
test('framed reader concurrent info and concurrent finish never duplicate owned transport operations',async()=>{
  const req=request(40),f=fake(Buffer.alloc(2)),r=new FramedMetadataReader(40,f.exchange);
  const first=r.header(req);await rejects(r.header(req),/busy or poisoned/);
  const h=await first,b=await r.body(h);for await (const _ of b.chunks){}
  const done=b.finish();await rejects(b.finish(),/already finishing\/finished/);deepEqual(await done,{...h,exactFrame:true,drained:true});
  await b.abortAndDrain();deepEqual(f.finishes,['info','body']);deepEqual(f.drains,[]);equal(f.calls.length,2);
});
test('framed reader refuses changing accessor OID and type before any exchange and stays idle',async()=>{
  const f=fake(Buffer.alloc(2)),r=new FramedMetadataReader(40,f.exchange),req=request(40);let reads=0;
  const changing={get oid(){return ++reads===1?req.oid:'bad';},get type(){return ++reads===2?'tree':'blob';}};
  await rejects(r.header(changing as MetadataRequest),/own data fields/);
  equal(reads,0);equal(f.calls.length,0);deepEqual(await collect(r,req),Buffer.alloc(2));equal(f.calls.length,2);
});
test('framed reader reserves before reentrant input descriptor trap and dispatches one exact pair',async()=>{
  const req=request(40),f=fake(Buffer.alloc(2)),r=new FramedMetadataReader(40,f.exchange);
  let nested:ReturnType<typeof r.header>|undefined;
  const dynamic=new Proxy(req,{getOwnPropertyDescriptor(target,key){
    if(key==='oid'){nested=r.header(request(40,'commit'));void nested.catch(()=>{});}
    return Reflect.getOwnPropertyDescriptor(target,key);
  }});
  deepEqual(await collect(r,dynamic),Buffer.alloc(2));ok(nested);await rejects(nested,/busy or poisoned/);
  deepEqual(f.calls.map(([role,asked])=>[role,asked.oid,asked.type]),[['info',req.oid,req.type],['body',req.oid,req.type]]);
  deepEqual(f.drains,[]);
});
test('framed reader abort wins deferred raw finish without a terminal or second drain',async()=>{
  const req=request(40),f=fake(Buffer.alloc(2));let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),hold=new Promise<void>(resolve=>{release=resolve;});
  const exchange:RawMetadataExchange={async open(role,asked,signal){
    const raw=await f.exchange.open(role,asked,signal);if(role==='info')return raw;
    return {...raw,async finish(){const terminal=await raw.finish();enter();await hold;return terminal;},
      async abortAndDrain(){await raw.abortAndDrain();release();}};
  }};
  const r=new FramedMetadataReader(40,exchange),h=await r.header(req),b=await r.body(h);
  for await(const _ of b.chunks){}
  const rejected=rejects(b.finish(),/metadata frame terminal mismatch|body inactive/);
  await entered;await b.abortAndDrain();await rejected;await b.abortAndDrain();
  deepEqual(f.drains,['body']);deepEqual(f.finishes,['info','body']);equal(f.calls.length,2);
  await rejects(r.header(req),/busy or poisoned/);
});
test('framed reader abort settles blocked raw iterator without emitting late bytes',async()=>{
  const req=request(40),payload=Buffer.from('abc'),f=fake(payload);let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),hold=new Promise<void>(resolve=>{release=resolve;});
  let rawDrains=0,rawFinishes=0;
  const exchange:RawMetadataExchange={async open(role,asked,signal){
    if(role==='info')return f.exchange.open(role,asked,signal);
    const header=Buffer.from(asked.oid+' '+asked.type+' '+payload.length+'\n');
    return {chunks:(async function*(){yield header;enter();await hold;yield Buffer.concat([payload,Buffer.from('\n')]);})(),
      async finish(){rawFinishes++;return {role,oid:asked.oid,frameBytes:header.length+payload.length+1,exactEnd:true,drained:true};},
      async abortAndDrain(){rawDrains++;release();}};
  }};
  const r=new FramedMetadataReader(40,exchange),h=await r.header(req),b=await r.body(h),iterator=b.chunks[Symbol.asyncIterator]();
  const rejected=rejects(iterator.next(),/body inactive/);await entered;await b.abortAndDrain();await rejected;
  await b.abortAndDrain();equal(rawDrains,1);equal(rawFinishes,0);await rejects(b.finish(),/not fully consumed/);
  equal(rawDrains,1);await rejects(r.header(req),/busy or poisoned/);
});
