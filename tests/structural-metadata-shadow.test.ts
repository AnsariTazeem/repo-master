import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, lstatSync, renameSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { StructuralShadow, structuralBatchLimits, type StructuralMetadataReader, type StructuralMetadataReadPermit, type MetadataHeader, type MetadataRequest, type StructuralScope, type StructuralStageProgress, type RawStructuralRow } from '../src/server/structural/index.ts';

type Kind = 'commit' | 'tree';
type RawEntry = { name: Buffer; mode: '40000' | '100644' | '100755' | '120000' | '160000'; oid: string };
function data(width: 40 | 64) {
  const algorithm = width === 40 ? 'sha1' : 'sha256', objects = new Map<string, { type: Kind; body: Buffer }>();
  const oid = (kind: string, b: Buffer) => createHash(algorithm).update(kind + ' ' + b.length + '\0').update(b).digest('hex');
  const add = (type: Kind, body: Buffer) => { const id = oid(type, body); objects.set(id, { type, body }); return id; };
  const leaf = (tag: string) => oid('blob', Buffer.from(tag)); // deliberately not in metadata reader
  const entry = (name: string | Buffer, mode: RawEntry['mode'], id: string): RawEntry => ({ name: typeof name === 'string' ? Buffer.from(name) : Buffer.from(name), mode, oid: id });
  const tree = (entries: RawEntry[]) => {
    const order = (e: RawEntry) => Buffer.concat([e.name, Buffer.from([e.mode === '40000' ? 47 : 0])]);
    return add('tree', Buffer.concat([...entries].sort((a, b) => Buffer.compare(order(a), order(b))).map(e => Buffer.concat([Buffer.from(e.mode + ' '), e.name, Buffer.from([0]), Buffer.from(e.oid, 'hex')]))));
  };
  const commit = (treeId: string) => add('commit', Buffer.from('tree ' + treeId + '\nauthor Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\nsynthetic metadata\n'));
  return { objects, leaf, entry, tree, commit, oid, add };
}
type Fixture = ReturnType<typeof data>;
function scopeFor(root: string, revision: string): StructuralScope {
  return { repository: 'repo', upstream: '1234', artifact: 'artifact', workspace: 'workspace', branch: 'feature/slash', epoch: '5', generation: randomUUID(),
    role: { kind: 'landed', pull: 42 }, revision, tree: root };
}
function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'structural-shadow-test-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); }); return dir;
}
function reader(f: Fixture, options: {
  chunk?: number; header?: (request: MetadataRequest, original: MetadataHeader) => MetadataHeader;
  body?: (header: MetadataHeader, raw: Buffer) => Buffer; afterChunk?: (header: MetadataHeader, n: number) => void;
  badTerminal?: boolean;
} = {}) {
  const headers: MetadataRequest[] = [], bodies: MetadataHeader[] = [];
  let drained = 0, finished = 0;
  const read: StructuralMetadataReader = {
    async header(request) {
      headers.push(request); const v = f.objects.get(request.oid);
      if (!v) throw new Error('missing metadata');
      const h = { oid: request.oid, type: v.type, bytes: v.body.length };
      return options.header?.(request, h) ?? h;
    },
    async body(header) {
      bodies.push(header); const v = f.objects.get(header.oid);
      if (!v) throw new Error('unavailable body');
      const raw = options.body?.(header, v.body) ?? v.body;
      return {
        chunks: (async function* () {
          let n = 0;
          for (let at = 0; at < raw.length; at += options.chunk ?? 13) {
            yield raw.subarray(at, at + (options.chunk ?? 13)); options.afterChunk?.(header, ++n);
          }
        })(),
        async finish() { finished++; return { ...header, bytes: options.badTerminal ? header.bytes + 1 : header.bytes, exactFrame: true as const, drained: true as const }; },
        async abortAndDrain() { drained++; },
      };
    },
  };
  return { read, headers, bodies, counts: () => ({ drained, finished }) };
}
async function finish(shadow: StructuralShadow, read: StructuralMetadataReader): Promise<void> {
  for (let i = 0; i < 4096; i++) {
    const p = await shadow.step(read); if (p.phase === 'complete') { try { shadow.receipt(); return; } catch { /* an unsealed complete checkpoint still needs final verification */ } }
  }
  throw new Error('test fixture did not finish');
}
function allRows(shadow: StructuralShadow): RawStructuralRow[] {
  let cursor = -1; const rows: RawStructuralRow[] = [];
  for (;;) {
    const page = shadow.page(cursor, 37);
    if (!page.length) return rows;
    rows.push(...page); cursor = page.at(-1)!.ordinal;
  }
}
function mixed(width: 40 | 64) {
  const f = data(width), exec = f.leaf('exec'), blob = f.leaf('leaf'), link = f.leaf('symlink'), gitlink = f.leaf('unreachable');
  const shared = f.tree([f.entry('z', '100644', blob)]), empty = f.tree([]);
  const root = f.tree([f.entry('a-', '100644', blob), f.entry('a', '40000', shared), f.entry('r', '40000', shared), f.entry('empty','40000',empty),
    f.entry('link','120000',link), f.entry('sub','160000',gitlink), f.entry('exec','100755',exec), f.entry(Buffer.from([0xff]),'100644',blob),
    f.entry('é','100644',blob), f.entry('e\u0301','100644',blob), f.entry('line\nname','100644',blob), f.entry('back\\slash','100644',blob)]);
  const revision = f.commit(root);
  const expected = ['a','a/z','a-','back\\slash','empty','exec','e\u0301','line\nname','link','r','r/z','sub','é',Buffer.from([0xff])].map(s => (typeof s === 'string' ? Buffer.from(s) : Buffer.from(s)).toString('hex'));
  return { f, root, revision, shared, empty, expected, leafIds: [exec, blob, link, gitlink] };
}
for (const width of [40, 64] as const) test('complete raw identity and exact folder counts in ' + width + '-hex format', async t => {
  const x = mixed(width), r = reader(x.f, {chunk: 3}), s = StructuralShadow.create({directory: directory(t), scope: scopeFor(x.root,x.revision), attempt: 'one', currentAuthority: () => true});
  try {
    throws(() => s.receipt()); await finish(s,r.read);
    const rows=allRows(s); deepEqual(rows.map(x=>x.pathHex),x.expected); deepEqual(rows.map(x=>x.ordinal), [...Array(14).keys()]);
    equal(s.receipt().rows,14);equal(s.receipt().leaves,11);equal(s.receipt().directories,3);equal(s.receipt().rootDirect,12);
    deepEqual(s.folder('61'),{pathHex:'61',direct:1,leaves:1});
    deepEqual(s.folder(Buffer.from('empty').toString('hex')),{pathHex:Buffer.from('empty').toString('hex'),direct:0,leaves:0});
    equal(rows.find(x=>x.mode==='160000')?.type,'commit'); equal(rows.find(x=>x.mode==='120000')?.eligibility,'none');
    equal(r.bodies.filter(h=>h.oid===x.shared).length,1);
    ok(r.headers.every(h=>!x.leafIds.includes(h.oid))); ok(r.bodies.every(h=>!x.leafIds.includes(h.oid)));
    equal(r.counts().drained,0);
  } finally { s.close(); }
});
test('large tree crosses many input and durable row batches with no total file cap', async t=>{
  const f=data(40), blob=f.leaf('arbitrary'), names=Array.from({length:901},(_,i)=>'file-'+String(i).padStart(5,'0')+'x'.repeat(160));
  const root=f.tree(names.map(n=>f.entry(n,'100644',blob))), revision=f.commit(root), r=reader(f,{chunk:1024});
  ok(f.objects.get(root)!.body.length>structuralBatchLimits.chunkBytes);
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(root,revision),attempt:'one',currentAuthority:()=>true});
  try{
    await finish(s,r.read);equal(s.receipt().leaves,901);ok(s.progress().waves>=4);
    deepEqual(allRows(s).map(r=>Buffer.from(r.pathHex,'hex').toString()),names);
    equal(s.folder('')?.direct,901);equal(r.bodies.length,2);
    throws(()=>s.page(-1,129));
  }finally{s.close();}
});
test('physical reopen resumes exact prefix under a new fence and rechecks root metadata', async t=>{
  const x=mixed(40), dir=directory(t), scope=scopeFor(x.root,x.revision), a=reader(x.f);
  let active='old'; const auth=(_scope:StructuralScope,attempt:string)=>attempt===active;
  const old=StructuralShadow.create({directory:dir,scope,attempt:'old',currentAuthority:auth});
  await old.step(a.read);await old.step(a.read);await old.step(a.read);
  const prior=old.progress();ok(prior.nextOrdinal>0);equal(prior.phase,'walking');old.close();
  active='new';const b=reader(x.f);
  const resumed=StructuralShadow.resume({directory:dir,scope,attempt:'new',previousAttempt:'old',previous:prior,currentAuthority:auth});
  try{
    deepEqual(resumed.progress(),prior);throws(()=>resumed.receipt());
    await finish(resumed,b.read);equal(b.bodies[0]?.oid,x.revision);
    deepEqual(allRows(resumed).map(r=>r.pathHex),x.expected);equal(resumed.receipt().leaves,11);
  }finally{resumed.close();}
});
test('resume rejects wrong scope, stale checkpoint, same token and revoked authority',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f),allow=()=>true;
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:allow});
  await s.step(r.read);const prior=s.progress();s.close();
  const opts={directory:dir,scope,attempt:'two',previousAttempt:'one',previous:prior,currentAuthority:allow};
  throws(()=>StructuralShadow.resume({...opts,scope:{...scope,branch:'other'}}));
  throws(()=>StructuralShadow.resume({...opts,previous:{...prior,chain:'0'.repeat(64)}}));
  throws(()=>StructuralShadow.resume({...opts,attempt:'one'}));
  throws(()=>StructuralShadow.resume({...opts,currentAuthority:()=>false}));
  const v=StructuralShadow.resume(opts);try{await finish(v,r.read);equal(v.receipt().rows,14);}finally{v.close();}
});
test('missing metadata fails before body and never certifies a prefix',async t=>{
  const x=mixed(40),r=reader(x.f),s=StructuralShadow.create({directory:directory(t),scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true});
  try{await s.step(r.read);x.f.objects.delete(x.root);
    await rejects(s.step(r.read),/missing metadata/);equal(r.bodies.length,1);equal(s.progress().nextOrdinal,0);throws(()=>s.receipt());throws(()=>s.page(-1));
  }finally{s.close();}
});
test('wrong typed metadata header cannot request body',async t=>{
  const x=mixed(40),r=reader(x.f,{header:(request,h)=>request.type==='tree'?{...h,type:'commit'}:h});
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true});
  try{await s.step(r.read);await rejects(s.step(r.read),/header mismatch/);equal(r.bodies.length,1);throws(()=>s.receipt());}finally{s.close();}
});
test('truncated or wrong-hash tree drains body and never seals',async t=>{
  for(const mismatch of ['short','hash'] as const){
    const x=mixed(40),r=reader(x.f,{body:(h,b)=>h.type!=='tree'?b:mismatch==='short'?b.subarray(0,-1):Buffer.concat([b.subarray(0,-1),Buffer.from([b.at(-1)!^1])])});
    const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true});
    try{await s.step(r.read);await rejects(s.step(r.read),/metadata/);equal(r.counts().drained,1);throws(()=>s.receipt());}finally{s.close();}
  }
});
test('invalid terminal framing or drain cannot mark commit verified',async t=>{
  const x=mixed(40),r=reader(x.f,{badTerminal:true}),s=StructuralShadow.create({directory:directory(t),scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true});
  try{await rejects(s.step(r.read),/terminal/);equal(s.progress().phase,'need-commit');equal(r.counts().drained,1);throws(()=>s.receipt());}finally{s.close();}
});
test('raw duplicate component with different mode rejects physical unique key',async t=>{
  const f=data(40),empty=f.tree([]),root=f.tree([f.entry('same','100644',f.leaf('x')),f.entry('same','40000',empty)]),revision=f.commit(root),r=reader(f);
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(root,revision),attempt:'one',currentAuthority:()=>true});
  try{await s.step(r.read);await rejects(s.step(r.read));equal(s.progress().nextOrdinal,0);throws(()=>s.receipt());}finally{s.close();}
});
test('out-of-profile single raw component fails explicitly without truncation',async t=>{
  const f=data(40),root=f.tree([f.entry(Buffer.alloc(structuralBatchLimits.componentBytes+1,97),'100644',f.leaf('raw'))]),r=reader(f,{chunk:1024});
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(root,f.commit(root)),attempt:'one',currentAuthority:()=>true});
  try{await s.step(r.read);await rejects(s.step(r.read),/lossless profile/);equal(r.counts().drained,1);equal(s.progress().nextOrdinal,0);throws(()=>s.receipt());}finally{s.close();}
});
test('root mismatch rejects even when commit bytes themselves have exact Git hash',async t=>{
  const x=mixed(40),other=x.f.tree([]),r=reader(x.f),s=StructuralShadow.create({directory:directory(t),scope:scopeFor(other,x.revision),attempt:'one',currentAuthority:()=>true});
  try{await rejects(s.step(r.read),/root identity/);equal(r.counts().drained,1);equal(s.progress().phase,'need-commit');}finally{s.close();}
});
test('authority loss after streamed partial tree can resume without consuming unsealed entries',async t=>{
  const f=data(40), names=Array.from({length:600},(_,i)=>'f'+String(i).padStart(5,'0')),root=f.tree(names.map(n=>f.entry(n,'100644',f.leaf(n)))),revision=f.commit(root);
  const scope=scopeFor(root,revision),dir=directory(t);let active='old';
  const auth=(_scope:StructuralScope,attempt:string)=>attempt===active;
  const a=reader(f,{chunk:8192,afterChunk:(h,n)=>{if(h.type==='tree'&&n===2)active='none';}});
  const s=StructuralShadow.create({directory:dir,scope,attempt:'old',currentAuthority:auth});
  await s.step(a.read);const prior=s.progress();await rejects(s.step(a.read),/scope\/fence/);equal(a.counts().drained,1);s.close();
  active='new';const b=reader(f),next=StructuralShadow.resume({directory:dir,scope,attempt:'new',previousAttempt:'old',previous:prior,currentAuthority:auth});
  try{await finish(next,b.read);deepEqual(allRows(next).map(r=>Buffer.from(r.pathHex,'hex').toString()),names);}finally{next.close();}
});
test('closed-file same-count inventory tampering is rejected on resume',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f);
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:()=>true});await finish(s,r.read);const prior=s.progress();s.close();
  const db=new DatabaseSync(join(dir,'structural-shadow.sqlite'));
  try {db.prepare('UPDATE inventory SET oid=? WHERE ordinal=1').run('a'.repeat(40));} finally {db.close();}
  throws(()=>StructuralShadow.resume({directory:dir,scope,attempt:'two',previousAttempt:'one',previous:prior,currentAuthority:()=>true}),/replayed raw row/);
});
test('existing unrelated DB pathname is never opened writable by create',t=>{
  const dir=directory(t),p=join(dir,'structural-shadow.sqlite'),bytes=Buffer.from('unrelated fixture');
  writeFileSync(p,bytes,{mode:0o600});
  const x=mixed(40);throws(()=>StructuralShadow.create({directory:dir,scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true}));
  deepEqual(readFileSync(p),bytes);
});
test('empty root is complete with explicit zero folder counts',async t=>{
  const f=data(40),root=f.tree([]),r=reader(f),s=StructuralShadow.create({directory:directory(t),scope:scopeFor(root,f.commit(root)),attempt:'one',currentAuthority:()=>true});
  try {await finish(s,r.read);equal(s.receipt().rows,0);equal(s.receipt().leaves,0);equal(s.receipt().directories,0);deepEqual(s.folder(''),{pathHex:'',direct:0,leaves:0});deepEqual(s.page(-1),[]);}
  finally{s.close();}
});
test('byte-limited output pages conserve large raw names without a total row cap',async t=>{
  const f=data(40),names=Array.from({length:8},(_,i)=>String(i)+'q'.repeat(32000)),root=f.tree(names.map(n=>f.entry(n,'100644',f.leaf(n)))),r=reader(f,{chunk:4096});
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(root,f.commit(root)),attempt:'one',currentAuthority:()=>true});
  try {
    await finish(s,r.read);const first=s.page(-1);ok(first.length<8&&first.length>0);
    ok(first.reduce((n,row)=>n+Buffer.byteLength(JSON.stringify(row)+'\n'),0)<=structuralBatchLimits.pageBytes);
    deepEqual(allRows(s).map(row=>Buffer.from(row.pathHex,'hex').toString()),names);
  }finally{s.close();}
});
test('oversize transport chunk fails closed without truncated inventory',async t=>{
  const f=data(40),names=Array.from({length:400},(_,i)=>String(i).padStart(4,'0')+'x'.repeat(180)),root=f.tree(names.map(n=>f.entry(n,'100644',f.leaf(n))));
  const r=reader(f,{chunk:structuralBatchLimits.chunkBytes+1}),s=StructuralShadow.create({directory:directory(t),scope:scopeFor(root,f.commit(root)),attempt:'one',currentAuthority:()=>true});
  try{await s.step(r.read);await rejects(s.step(r.read),/chunk exceeds/);equal(r.counts().drained,1);throws(()=>s.receipt());}finally{s.close();}
});
test('sealed private candidate still requires current read authority',async t=>{
  const x=mixed(40),r=reader(x.f);let current=true;
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>current});
  try{await finish(s,r.read);equal(s.receipt().rows,14);current=false;throws(()=>s.receipt());throws(()=>s.page(-1));throws(()=>s.folder(''));}finally{s.close();}
});
test('malformed acquired metadata body with available drain is cleaned exactly once',async t=>{
  const x=mixed(40),base=reader(x.f);
  const malformed:StructuralMetadataReader={
    header: request=>base.read.header(request),
    async body(header){
      const acquired=await base.read.body(header);
      // Deliberately malformed dynamic adapter boundary for negative control.
      return {...acquired,finish:undefined} as unknown as Awaited<ReturnType<StructuralMetadataReader['body']>>;
    },
  };
  const s=StructuralShadow.create({directory:directory(t),scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true});
  try{await rejects(s.step(malformed),/terminal\/drain/);deepEqual(base.counts(),{drained:1,finished:0});equal(s.progress().phase,'need-commit');throws(()=>s.receipt());}
  finally{s.close();}
});
test('post-seal raw peer SQLite mutation invalidates every sealed read on original handle',async t=>{
  const x=mixed(40),dir=directory(t),r=reader(x.f),s=StructuralShadow.create({directory:dir,scope:scopeFor(x.root,x.revision),attempt:'one',currentAuthority:()=>true});
  try {
    await finish(s,r.read);equal(s.receipt().rows,14);
    const db=new DatabaseSync(join(dir,'structural-shadow.sqlite'));
    try{equal(db.prepare("UPDATE folders SET leaves=leaves+1 WHERE path=?").run(Buffer.alloc(0)).changes,1);}
    finally{db.close();}
    throws(()=>s.receipt(),/physical generation changed/);throws(()=>s.page(-1),/physical generation changed/);throws(()=>s.folder(''),/physical generation changed/);
  }finally{s.close();}
});
test('sealed closed candidate resumes under exact new attempt and root reverify',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f);
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:()=>true});
  await finish(s,r.read);const receipt=s.receipt(),prior=s.progress();s.close();
  const resumed=StructuralShadow.resume({directory:dir,scope,attempt:'two',previousAttempt:'one',previous:prior,currentAuthority:()=>true}), next=reader(x.f);
  try{throws(()=>resumed.receipt(),/not sealed\/current/);await resumed.step(next.read);deepEqual(resumed.receipt(),receipt);equal(next.bodies.length,1);equal(next.bodies[0]?.oid,x.revision);}
  finally{resumed.close();}
});
test('resume rejects switched journal mode rather than mutating it back',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f),s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:()=>true});
  await s.step(r.read);const prior=s.progress();s.close();
  const path=join(dir,'structural-shadow.sqlite'), db=new DatabaseSync(path);
  try{equal(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode,'wal');}finally{db.close();}
  const files=readdirSync(dir).sort(), physical=readFileSync(path), stamp=lstatSync(path,{bigint:true});
  equal(physical[18],2);equal(physical[19],2); // SQLite WAL format
  throws(()=>StructuralShadow.resume({directory:dir,scope,attempt:'two',previousAttempt:'one',previous:prior,currentAuthority:()=>true}),/unverified staging (journal mode|sidecars)/);
  deepEqual(readdirSync(dir).sort(),files);deepEqual(readFileSync(path),physical);
  const after=lstatSync(path,{bigint:true});equal(after.mtimeNs,stamp.mtimeNs);equal(after.ctimeNs,stamp.ctimeNs);equal(after.ino,stamp.ino);
});
test('resume refuses oversize persisted checkpoint before JSON decoding',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f),s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:()=>true});
  await s.step(r.read);const prior=s.progress();s.close();
  const db=new DatabaseSync(join(dir,'structural-shadow.sqlite'));
  try{db.prepare('UPDATE shadow_meta SET checkpoint=?').run('['+'x'.repeat(384*1024)+']');}finally{db.close();}
  throws(()=>StructuralShadow.resume({directory:dir,scope,attempt:'two',previousAttempt:'one',previous:prior,currentAuthority:()=>true}),/checkpoint exceeds lossless profile/);
});

test('peer mutation is blocked by the final private seal lock and exact candidate remains fresh',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f);
  let peer:DatabaseSync|undefined, blocked=false;
  const auth=()=>{
    if(!peer||blocked)return true;
    const meta=peer.prepare('SELECT checkpoint,seal FROM shadow_meta WHERE id=1').get();
    if(typeof meta?.checkpoint!=='string'||JSON.parse(meta.checkpoint).phase!=='complete'||meta.seal!==null)return true;
    // Distinguish callbacks before the seal lock from callbacks inside it:
    // an unlocked probe rolls back with no mutation. At the locked point,
    // prove an actual peer same-count UPDATE cannot commit.
    try{peer.exec('BEGIN IMMEDIATE');peer.exec('ROLLBACK');return true;}
    catch(e){ok(e instanceof Error&&/locked|busy/i.test(e.message));}
    throws(()=>peer!.prepare("UPDATE folders SET leaves=leaves+1 WHERE path=?").run(Buffer.alloc(0)),/locked|busy/i);
    blocked=true;return true;
  };
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:auth});
  peer=new DatabaseSync(join(dir,'structural-shadow.sqlite'),{timeout:0});
  try{
    await finish(s,r.read);ok(blocked);equal(s.receipt().leaves,11);deepEqual(allRows(s).map(row=>row.pathHex),x.expected);
    equal(s.folder('')?.leaves,11);
  }finally{peer.close();s.close();}
});

test('same-scope marker and DB replacement during callback cannot bind old connection or resume receipt',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f);
  const path=join(dir,'structural-shadow.sqlite'),mp=join(dir,'structural-shadow.identity.json');let replace=false;
  const auth=()=>{
    if(replace){
      replace=false;const old=join(dir,'original-fixture.sqlite');renameSync(path,old);copyFileSync(old,path);chmodSync(path,0o600);
      const physical=lstatSync(path,{bigint:true}),marker=JSON.parse(readFileSync(mp,'utf8'));
      marker.device=physical.dev.toString();marker.inode=physical.ino.toString();writeFileSync(mp,JSON.stringify(marker)+'\n');
    }
    return true;
  };
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:auth});
  await finish(s,r.read);const prior=s.progress();replace=true;
  try{throws(()=>s.progress(),/marker physical identity/);}
  finally{s.close();}
  throws(()=>StructuralShadow.resume({directory:dir,scope,attempt:'two',previousAttempt:'one',previous:prior,currentAuthority:()=>true}),/physical identity denied/);
});
test('peer mutation inside last post-read authority callback is rejected before return',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),r=reader(x.f);
  let armed=false,calls=0,peer:DatabaseSync|undefined;
  const auth=()=>{
    if(armed&&++calls===3){
      equal(peer!.prepare('UPDATE folders SET leaves=leaves+1 WHERE path=?').run(Buffer.alloc(0)).changes,1);
    }
    return true;
  };
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:auth});
  peer=new DatabaseSync(join(dir,'structural-shadow.sqlite'),{timeout:0});
  try{
    await finish(s,r.read);armed=true;throws(()=>s.receipt(),/physical generation changed/);equal(calls,3);
  }finally{peer.close();s.close();}
});


for (const kind of ['commit','tree'] as const) test('abort after complete '+kind+' read cannot advance its checkpoint or seal', async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),dir=directory(t),controller=new AbortController();
  let terminal=false,queued=false,sealedAbort:AbortController|undefined;
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:()=>{
    // The transport terminal has returned; abort after the final synchronous
    // authority check but before the outer await can write the checkpoint/seal.
    if(terminal&&!queued){queued=true;queueMicrotask(()=>controller.abort(new Error('post-terminal boundary abort')));}
    if(sealedAbort){const abort=sealedAbort;sealedAbort=undefined;abort.abort(new Error('sealed progress cancelled'));}
    return true;
  }});
  const raw=reader(x.f);
  const guarded:StructuralMetadataReader={
    header:(request,signal)=>raw.read.header(request,signal),
    async body(h,signal){
      const inner=await raw.read.body(h,signal);
      return {...inner,async finish(){const result=await inner.finish();if(h.type===kind)terminal=true;return result;}};
    },
  };
  const peer=new DatabaseSync(join(dir,'structural-shadow.sqlite'),{readOnly:true});
  try{
    if(kind==='tree')await s.step(guarded,controller.signal);
    const previous=s.progress();
    await rejects(s.step(guarded,controller.signal),/post-terminal boundary abort/);
    ok(controller.signal.aborted);ok(queued);equal(raw.counts().finished,kind==='tree'?2:1);equal(raw.counts().drained,0);
    const after=s.progress();equal(after.phase,previous.phase);equal(after.checkpointSHA256,previous.checkpointSHA256);
    if(kind==='tree')equal(peer.prepare('SELECT sealed FROM metadata_objects WHERE oid=?').get(x.root)?.sealed,0);
    else equal(after.phase,'need-commit');
    throws(()=>s.receipt());terminal=false;
    const clean=reader(x.f);await finish(s,clean.read);
    const sealed=s.receipt(),requests=clean.headers.length;equal(sealed.rows,14);
    // An authority callback may cancel even an already-sealed read-only step.
    const abort=new AbortController();sealedAbort=abort;
    await rejects(s.step(clean.read,abort.signal),/sealed progress cancelled/);
    equal(clean.headers.length,requests);deepEqual(s.receipt(),sealed);
  }finally{peer.close();s.close();}
});

test('native request witness can admit only the actual active commit or checkpoint-discovered tree, never a resident unrelated OID', async t => {
  const x=mixed(40), scope={...scopeFor(x.root,x.revision),fence:'7'}, unrelated=x.f.tree([x.f.entry('other','100644',x.f.leaf('other'))]);
  const s=StructuralShadow.create({directory:directory(t),scope,attempt:'one',currentAuthority:()=>true});
  let prior:StructuralMetadataReadPermit|undefined, current:StructuralMetadataReadPermit|undefined;
  const seen:MetadataRequest[]=[];
  const r=reader(x.f,{
    header(req,h){
      if(prior) throws(()=>prior!.assertCurrent());
      current=s.metadataPermit(scope,'one',req);seen.push(req);
      equal(Object.isFrozen(current),true);equal(Object.isFrozen(current.request),true);deepEqual(current.request,req);
      equal(current,s.metadataPermit(scope,'one',req));current.assertCurrent();
      throws(()=>s.metadataPermit({...scope,fence:'8'},'one',req));
      throws(()=>s.metadataPermit({...scope,role:{kind:'before',pull:42}},'one',req));
      throws(()=>s.metadataPermit(scope,'other',req));
      throws(()=>s.metadataPermit(scope,'one',{type:'tree',oid:unrelated}));
      throws(()=>s.metadataPermit(scope,'one',{type:'tree',oid:x.leafIds[0]!}));
      if(req.oid!==x.shared) throws(()=>s.metadataPermit(scope,'one',{type:'tree',oid:x.shared}));
      if(req.type==='commit') throws(()=>s.metadataPermit(scope,'one',{type:'tree',oid:x.root}));
      return h;
    },
    body(h,b){
      equal(current,s.metadataPermit(scope,'one',h));current!.assertCurrent();prior=current;return b;
    }
  });
  try{
    throws(()=>s.metadataPermit(scope,'one',{type:'commit',oid:x.revision}));
    await finish(s,r.read);equal(s.receipt().rows,14);
    deepEqual(seen,[{type:'commit',oid:x.revision},{type:'tree',oid:x.root},{type:'tree',oid:x.shared},{type:'tree',oid:x.empty}]);
    throws(()=>prior!.assertCurrent());
    throws(()=>s.metadataPermit(scope,'one',prior!.request));
  }finally{s.close();}
});
test('resumed exact attempt can reverify commit then admit its discovered next tree without rereading a sealed root',async t=>{
  const x=mixed(64),scope={...scopeFor(x.root,x.revision),fence:'2'},dir=directory(t);let attempt='old';
  const auth=(_s:StructuralScope,a:string)=>a===attempt;
  const old=StructuralShadow.create({directory:dir,scope,attempt,currentAuthority:auth});
  let obsolete:StructuralMetadataReadPermit|undefined;
  const initial=reader(x.f,{header(req,h){obsolete=old.metadataPermit(scope,'old',req);obsolete.assertCurrent();return h;}});
  await old.step(initial.read);await old.step(initial.read);
  const previous=old.progress();equal(previous.phase,'walking');
  equal(obsolete!.request.oid,x.root);throws(()=>obsolete!.assertCurrent());old.close();attempt='new';
  const resumed=StructuralShadow.resume({directory:dir,scope,attempt:'new',previousAttempt:'old',previous,currentAuthority:auth});
  const seen:string[]=[];let live:StructuralMetadataReadPermit|undefined;
  const next=reader(x.f,{header(req,h){
    if(live)throws(()=>live!.assertCurrent());throws(()=>obsolete!.assertCurrent());
    throws(()=>resumed.metadataPermit(scope,'old',req));live=resumed.metadataPermit(scope,'new',req);live.assertCurrent();seen.push(req.oid);return h;
  }});
  try{
    await finish(resumed,next.read);
    deepEqual(seen,[x.revision,x.shared,x.empty]);ok(!seen.includes(x.root));equal(resumed.receipt().rows,14);
    throws(()=>live!.assertCurrent());
  }finally{resumed.close();}
});
test('cancelled metadata request drains body and a same-OID retry cannot revive old permit',async t=>{
  const x=mixed(40),scope={...scopeFor(x.root,x.revision),fence:'1'},controller=new AbortController();
  const s=StructuralShadow.create({directory:directory(t),scope,attempt:'one',currentAuthority:()=>true});
  let held:StructuralMetadataReadPermit|undefined,old:StructuralMetadataReadPermit|undefined,cancel=true;
  const r=reader(x.f,{chunk:3,header(req,h){
    held=s.metadataPermit(scope,'one',req);held.assertCurrent();
    if(old){ok(held!==old);throws(()=>old!.assertCurrent());}return h;
  },afterChunk(h){
    if(cancel&&h.type==='tree'){cancel=false;old=held;controller.abort();throws(()=>old!.assertCurrent());}
  }});
  try{
    await s.step(r.read,controller.signal);await rejects(s.step(r.read,controller.signal));
    equal(r.counts().drained,1);equal(old!.request.oid,x.root);throws(()=>old!.assertCurrent());throws(()=>s.receipt());
    await finish(s,r.read);equal(s.receipt().rows,14);
    throws(()=>old!.assertCurrent());
  }finally{s.close();}
});
test('same-scope peer checkpoint mutation and restore permanently deny the native owner until validated resume',async t=>{
  const x=mixed(40),scope={...scopeFor(x.root,x.revision),fence:'3'},dir=directory(t);let attempt='one',closed=false;
  const auth=(_scope:StructuralScope,token:string)=>token===attempt;
  const s=StructuralShadow.create({directory:dir,scope,attempt,currentAuthority:auth});
  const previous=s.progress();
  const peer=new DatabaseSync(join(dir,'structural-shadow.sqlite'));let held:StructuralMetadataReadPermit|undefined;
  const r=reader(x.f,{header(req,h){
    held=s.metadataPermit(scope,'one',req);const prior=peer.prepare('SELECT checkpoint,chain FROM shadow_meta WHERE id=1').get()!;
    const chain=String(prior.chain), checkpoint=String(prior.checkpoint), replacement=(chain[0]==='a'?'b':'a').repeat(64);
    peer.prepare('UPDATE shadow_meta SET checkpoint=?,chain=? WHERE id=1').run(' '+checkpoint,replacement);
    throws(()=>held!.assertCurrent(),/custody changed/);
    peer.prepare('UPDATE shadow_meta SET checkpoint=?,chain=? WHERE id=1').run(checkpoint,chain);
    throws(()=>held!.assertCurrent(),/no longer current/);return h;
  }});
  try{
    await rejects(s.step(r.read),/custody changed/);
    throws(()=>s.progress(),/validated resume required/);
    throws(()=>held!.assertCurrent());throws(()=>s.receipt());
    await rejects(s.step(reader(x.f).read),/validated resume required/);
    s.close();closed=true;attempt='two';
    const next=StructuralShadow.resume({directory:dir,scope,attempt,previousAttempt:'one',previous,currentAuthority:auth});
    try{
      const clean=reader(x.f,{header(req,h){next.metadataPermit(scope,attempt,req).assertCurrent();return h;}});
      await finish(next,clean.read);equal(next.receipt().rows,14);
    }finally{next.close();}
  }finally{peer.close();if(!closed)s.close();}
});
test('peer sealed ancestor substitution and ABA before child selection cannot authorize a foreign native OID',async t=>{
  for(const restoreBeforeRequest of [false,true]){
    const x=mixed(40), scope={...scopeFor(x.root,x.revision),fence:'4'},dir=directory(t);let attempt='one',closed=false;
    const foreign=x.f.tree([x.f.entry('unrelated','100644',x.f.leaf('unrelated'))]);
    const auth=(_scope:StructuralScope,token:string)=>token===attempt;
    const s=StructuralShadow.create({directory:dir,scope,attempt,currentAuthority:auth});
    const peer=new DatabaseSync(join(dir,'structural-shadow.sqlite'));
    const seen:string[]=[];const r=reader(x.f,{header(req,h){s.metadataPermit(scope,attempt,req).assertCurrent();seen.push(req.oid);return h;}});
    let prior:StructuralStageProgress|undefined;
    try{
      await s.step(r.read);await s.step(r.read);deepEqual(seen,[x.revision,x.root]);
      prior=s.progress();
      const set=peer.prepare('UPDATE tree_members SET oid=? WHERE tree=? AND name=?');
      equal(set.run(foreign,x.root,Buffer.from('a')).changes,1);
      if(restoreBeforeRequest)equal(set.run(x.shared,x.root,Buffer.from('a')).changes,1);
      await rejects(s.step(r.read),/custody changed/);
      deepEqual(seen,[x.revision,x.root]);ok(!seen.includes(foreign));
      const raw=peer.prepare('SELECT checkpoint,waves,chain FROM shadow_meta WHERE id=1').get()!;
      equal(createHash('sha256').update(String(raw.checkpoint)).digest('hex'),prior.checkpointSHA256);
      equal(raw.waves,prior.waves);equal(raw.chain,prior.chain);
      if(!restoreBeforeRequest)equal(set.run(x.shared,x.root,Buffer.from('a')).changes,1);
      await rejects(s.step(r.read),/validated resume required/);
      s.close();closed=true;attempt='next';
      const resumed=StructuralShadow.resume({directory:dir,scope,attempt,previousAttempt:'one',previous:prior,currentAuthority:auth});
      const later:string[]=[];
      const good=reader(x.f,{header(req,h){resumed.metadataPermit(scope,attempt,req).assertCurrent();later.push(req.oid);return h;}});
      try{
        await finish(resumed,good.read);equal(resumed.receipt().rows,14);
        deepEqual(later,[x.revision,x.shared,x.empty]);ok(!later.includes(foreign));
      }finally{resumed.close();}
    }finally{peer.close();if(!closed)s.close();}
  }
});
for(const kind of ['commit','tree'] as const)test('abort after complete '+kind+' read and witness check, before outer write continuation, cannot advance checkpoint or seal',async t=>{
  const x=mixed(40),scope={...scopeFor(x.root,x.revision),fence:'5'},dir=directory(t),controller=new AbortController();
  let terminal=false,afterTerminalChecks=0;
  const s=StructuralShadow.create({directory:dir,scope,attempt:'one',currentAuthority:()=>{
    // First check after the reader's actual terminal is streamMetadata's
    // final current() guard. The second is withMetadataRead's final permit
    // check: queue an abort which runs before its outer await continuation.
    if(terminal&&++afterTerminalChecks===2)queueMicrotask(()=>controller.abort(new Error('post-terminal boundary abort')));
    return true;
  }});
  const raw=reader(x.f);let permit:StructuralMetadataReadPermit|undefined;
  const guarded:StructuralMetadataReader={
    async header(req){permit=s.metadataPermit(scope,'one',req);permit.assertCurrent();return raw.read.header(req);},
    async body(h){
      const inner=await raw.read.body(h);
      return {...inner,async finish(){const result=await inner.finish();if(h.type===kind)terminal=true;return result;}};
    }
  };
  const peer=new DatabaseSync(join(dir,'structural-shadow.sqlite'),{readOnly:true});
  try{
    if(kind==='tree')await s.step(guarded,controller.signal);
    const previous=s.progress();
    await rejects(s.step(guarded,controller.signal),/post-terminal boundary abort/);
    ok(controller.signal.aborted);ok(afterTerminalChecks>=2);throws(()=>permit!.assertCurrent());
    const after=s.progress();equal(after.phase,previous.phase);equal(after.checkpointSHA256,previous.checkpointSHA256);
    if(kind==='tree')equal(peer.prepare('SELECT sealed FROM metadata_objects WHERE oid=?').get(x.root)?.sealed,0);
    else equal(after.phase,'need-commit');
    throws(()=>s.receipt());terminal=false;
    const clean=reader(x.f,{header(req,h){s.metadataPermit(scope,'one',req).assertCurrent();return h;}});
    await finish(s,clean.read);equal(s.receipt().rows,14);
  }finally{peer.close();s.close();}
});

test('fence-less historical scope retains ordinary reader support but cannot admit a native permit',async t=>{
  const x=mixed(40),scope=scopeFor(x.root,x.revision),s=StructuralShadow.create({directory:directory(t),scope,attempt:'one',currentAuthority:()=>true});
  let denied=0;const r=reader(x.f,{header(req,h){throws(()=>s.metadataPermit(scope,'one',req),/active workspace fence/);denied++;return h;}});
  try{await finish(s,r.read);equal(s.receipt().rows,14);equal(denied,r.headers.length);ok(denied>0);}finally{s.close();}
});
for(const phase of ['initialization','validation'] as const)test('native permit authority reentry is denied permanently during '+phase,async t=>{
  const x=mixed(40),scope={...scopeFor(x.root,x.revision),fence:'1'};
  let s!:StructuralShadow,armed=false,seen=0,held:StructuralMetadataReadPermit|undefined,request:MetadataRequest|undefined;
  const currentAuthority=()=>{if(armed){armed=false;seen++;
    if(phase==='initialization')throws(()=>s.metadataPermit(scope,'one',request!),/authority reentry/);
    else throws(()=>held!.assertCurrent(),/authority reentry/);
  }return true;};
  s=StructuralShadow.create({directory:directory(t),scope,attempt:'one',currentAuthority});
  const before=s.progress();
  const r=reader(x.f,{header(req,h){request=req;if(phase==='initialization')armed=true;
    held=s.metadataPermit(scope,'one',req);
    if(phase==='validation'){armed=true;held.assertCurrent();}
    return h;
  }});
  try{
    await rejects(s.step(r.read),/permit no longer current/);equal(seen,1);
    deepEqual(s.progress(),before);throws(()=>s.receipt());
    if(held)throws(()=>held!.assertCurrent(),/permit no longer current/);
    // A new actual read has its own permit identity; no denied in-flight witness revives.
    const good=reader(x.f,{header(req,h){s.metadataPermit(scope,'one',req).assertCurrent();return h;}});
    await finish(s,good.read);equal(s.receipt().rows,14);
  }finally{s.close();}
});


for(const reentry of ['permit','progress'] as const)test('shared authority evaluation fails closed before the native header when a callback reenters '+reentry,async t=>{
  const x=mixed(40),scope={...scopeFor(x.root,x.revision),fence:'1'};
  let s!:StructuralShadow,armed=false,seen=0;
  const currentAuthority=()=>{if(armed){armed=false;seen++;
    if(reentry==='permit')throws(()=>s.metadataPermit(scope,'one',{oid:x.revision,type:'commit'}),/authority reentry/);
    else throws(()=>s.progress(),/authority reentry/);
  }return true;};
  s=StructuralShadow.create({directory:directory(t),scope,attempt:'one',currentAuthority});
  const before=s.progress(),r=reader(x.f);armed=true;
  try{await rejects(s.step(r.read),/permit no longer current/);equal(seen,1);equal(r.headers.length,0);equal(r.bodies.length,0);
    deepEqual(s.progress(),before);throws(()=>s.receipt());
    const good=reader(x.f,{header(req,h){s.metadataPermit(scope,'one',req).assertCurrent();return h;}});
    await finish(s,good.read);equal(s.receipt().rows,14);
  }finally{s.close();}
});
test('a caught shared authority denial permanently invalidates the active permit even after the authority recovers',async t=>{
  const x=mixed(40),scope={...scopeFor(x.root,x.revision),fence:'1'};let valid=true;
  const s=StructuralShadow.create({directory:directory(t),scope,attempt:'one',currentAuthority:()=>valid});
  const before=s.progress();let held:StructuralMetadataReadPermit|undefined;
  const r=reader(x.f,{header(req,h){held=s.metadataPermit(scope,'one',req);valid=false;
    throws(()=>s.progress(),/staging scope\/fence invalid/);valid=true;
    throws(()=>held!.assertCurrent(),/permit no longer current/);return h;
  }});
  try{await rejects(s.step(r.read),/permit no longer current/);ok(held);deepEqual(s.progress(),before);throws(()=>s.receipt());
    throws(()=>held!.assertCurrent(),/permit no longer current/);
    const good=reader(x.f,{header(req,h){s.metadataPermit(scope,'one',req).assertCurrent();return h;}});
    await finish(s,good.read);equal(s.receipt().rows,14);
  }finally{s.close();}
});
