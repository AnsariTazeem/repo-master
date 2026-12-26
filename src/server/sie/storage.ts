import { AsyncLocalStorage } from 'node:async_hooks';
import { assertStorageCapacity, currentStorageReservation, withStorageReservation } from '../capacity/index.ts';

type Operation='encode'|'score'|'extract'|'chat';
const KiB=1024,MiB=KiB*KiB;
const maxReply=64*MiB;
const ledgerHeadroom=256*KiB;
type Lease={check():void};
type ProviderReservation={bytes:number;lease:Lease;busy:boolean};
const resultScope=new AsyncLocalStorage<ProviderReservation>();

/** Bound decoded JSON before parsing. Encoding batches scale with item count;
 * other operations return small structured metadata or a short summary. */
export function providerReplyLimit(operation:Operation,payload:unknown):number {
  if(operation==='encode'){
    const items=(payload as {items?:unknown}|null)?.items;
    const count=Array.isArray(items)?Math.max(1,items.length):1;
    return Math.min(maxReply,count*512*KiB);
  }
  return operation==='score'?MiB:operation==='chat'?512*KiB:256*KiB;
}
const allowance=(operation:Operation,payload:unknown)=>providerReplyLimit(operation,payload)*4+ledgerHeadroom;
export const streamingChatStorage=ledgerHeadroom;
const inodes=2;

function check(lease:Lease,bytes:number){
  lease.check();
  assertStorageCapacity('database',bytes,inodes);
}

/** Reserve through validation and persistent result publication. Each caller
 * obtains its own durable reservation, even if some unrelated parent is active. */
export function withProviderResultStorage<T>(operation:Operation,payload:unknown,work:(lease:Lease)=>Promise<T>):Promise<T>{
  const bytes=allowance(operation,payload);
  return withStorageReservation('database',bytes,inodes,lease=>
    resultScope.run({bytes,lease,busy:false},async()=>{
      check(lease,bytes);
      return work(lease);
    }));
}

export const hasProviderResultStorage=()=>!!resultScope.getStore();
export const providerStorageBytes=allowance;

/** Low-level sends may share only the exact persistent-result reservation,
 * sequentially. A concurrent nested sender must acquire separate capacity. */
export async function withProviderTransport<T>(bytes:number,work:(checkCapacity:()=>void)=>Promise<T>):Promise<T>{
  const parent=resultScope.getStore();
  const active=currentStorageReservation();
  if(parent&&!parent.busy&&parent.bytes>=bytes&&(!active||(active.target==='database'&&active.bytes>=bytes&&active.inodes>=inodes))){
    parent.busy=true;
    try{
      const guard=()=>check(parent.lease,bytes);
      guard();
      return await work(guard);
    }finally{parent.busy=false;}
  }
  return withStorageReservation('database',bytes,inodes,async lease=>{
    const guard=()=>check(lease,bytes);
    guard();
    return work(guard);
  });
}

/** Fetch may transparently decompress content. Count actual decoded bytes
 * rather than trusting Content-Length, and cancel a rejected body. */
export async function readProviderJson(response:Response,maxBytes:number,signal:AbortSignal):Promise<unknown|undefined>{
  const length=response.headers.get('content-length');
  if(length&&/^\d+$/.test(length)&&Number(length)>maxBytes){
    await response.body?.cancel().catch(()=>undefined);
    return undefined;
  }
  const reader=response.body?.getReader();
  if(!reader)return undefined;
  const chunks:Uint8Array[]=[];
  let size=0,drained=false;
  try{
    for(;;){
      signal.throwIfAborted();
      const {done,value}=await reader.read();
      if(done){drained=true;break;}
      signal.throwIfAborted();
      size+=value.byteLength;
      if(size>maxBytes)return undefined;
      if(value.byteLength)chunks.push(value);
    }
    try{return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));}
    catch{return undefined;}
  }finally{
    if(!drained)void reader.cancel().catch(()=>undefined);
    reader.releaseLock();
  }
}
