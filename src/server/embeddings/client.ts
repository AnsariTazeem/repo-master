import { callSie, sieKey, withProviderResultStorage, type SieCallOptions } from '../sie/index.ts';
import { StorageCapacityError } from '../capacity/index.ts';
import { contentHash } from './chunks.ts';
import type { EmbeddingStore } from './store.ts';
import type { Vector } from './types.ts';

export interface EmbedItem {
  hash: string;
  text: string;
}

/** Daily allowance of input tokens shared by every visitor. */
export interface EmbedBudget {
  /** Tokens left today; zero or less when the allowance is used up. */
  remaining(): number;
  /** Records tokens sent. */
  spend(tokens: number): void;
}

export interface EmbedSettings extends SieCallOptions {
  model: string;
  batchSize: number;
  /** When set, no batch is sent that would take the day past its allowance. */
  budget?: EmbedBudget;
}

export const budgetUsedUp = 'The daily embedding budget is used up';

/** Rough input size of a text in tokens, used to count the budget before a call is made. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export type EmbedOutcome =
  | { status: 'ok'; vectors: Map<string, Vector> }
  /** `vectors` holds what was available before the failure. */
  | { status: 'unavailable'; reason: string; vectors: Map<string, Vector> };

/** The hash that keys a question's vector; it cannot collide with the hash of code text. */
export const queryHash = (text: string) => contentHash(`question\0${text}`);

function normalize(values: unknown): Float32Array | undefined {
  if (!Array.isArray(values) || !values.length || values.length>8192 || !values.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined;
  const dense = Float32Array.from(values as number[]);
  if(!dense.every(Number.isFinite))return undefined;
  const length = Math.hypot(...dense);
  if (!length) return undefined;
  return dense.map((value) => value / length);
}

/** Reads one encode reply item; undefined when the dense or sparse output is missing or malformed. */
export function parseVector(item: unknown): Vector | undefined {
  const { dense: rawDense, sparse: rawSparse } = (item ?? {}) as { dense?: unknown; sparse?: unknown };
  const dense = normalize(Array.isArray(rawDense) ? rawDense : (rawDense as { values?: unknown } | null)?.values);
  const { indices, values } = (rawSparse ?? {}) as { indices?: unknown; values?: unknown };
  if (!dense || !Array.isArray(indices) || !Array.isArray(values) || indices.length !== values.length || indices.length>8192) return undefined;
  const valid =
    indices.every((index) => Number.isSafeInteger(index) && (index as number) >= 0) &&
    values.every((value) => typeof value === 'number' && Number.isFinite(value));
  return valid ? { dense, sparse: { indices: indices as number[], values: values as number[] } } : undefined;
}

/**
 * Embeds texts with dense and sparse outputs of one model. Vectors already stored for a hash are reused and
 * never sent again; new ones are sent in batches, stored, and reported through `onBatch`. A failed batch
 * stops the run and returns what exists so far.
 */
export async function embedItems(
  store: EmbeddingStore,
  kind: 'code' | 'query',
  items: EmbedItem[],
  settings: EmbedSettings,
  onBatch?: (done: number, total: number) => void,
): Promise<EmbedOutcome> {
  const unique = [...new Map(items.map((item) => [item.hash, item])).values()];
  const vectors = store.getVectors(settings.model, unique.map((item) => item.hash));
  const missing = unique.filter((item) => !vectors.has(item.hash));
  onBatch?.(unique.length - missing.length, unique.length);
  for (let start = 0; start < missing.length; start += settings.batchSize) {
    const batch = missing.slice(start, start + settings.batchSize);
    const tokens = batch.reduce((sum, item) => sum + estimateTokens(item.text), 0);
    if (settings.budget && settings.budget.remaining() < tokens) return { status: 'unavailable', reason: budgetUsedUp, vectors };
    if(!sieKey())return {status:'unavailable',reason:'SIE_API_KEY is not set',vectors};
    const payload={ items: batch.map((item,index)=>({id:String(index),text:item.text})),params:{output_types:['dense','sparse']} };
    try{
      const attempt=await withProviderResultStorage('encode',payload,async storage=>{
        const call=await callSie('encode',settings.model,payload,settings);
        if(call.status!=='ok')return {status:'unavailable',reason:call.reason} as const;
        const replied=(call.body as {items?:unknown}|null)?.items;
        const parsed=Array.isArray(replied)&&replied.length===batch.length?replied.map(parseVector):undefined;
        if(!parsed||parsed.some(vector=>!vector))return {status:'unavailable',reason:'SIE returned an invalid embedding'} as const;
        const entries=batch.map((item,index)=>({hash:item.hash,vector:parsed[index]!}));
        storage.check();
        settings.budget?.spend(tokens);
        store.putVectors(settings.model,kind,entries);
        return {status:'ok',entries} as const;
      });
      if(attempt.status!=='ok')return {status:'unavailable',reason:attempt.reason,vectors};
      for(const {hash,vector} of attempt.entries)vectors.set(hash,vector);
    }catch(error){
      // A background index job must be released rather than marked completed
      // when storage is full. Query-time search can fall back to lexical evidence.
      if(kind==='query'&&error instanceof StorageCapacityError)return {status:'unavailable',reason:error.message,vectors};
      throw error;
    }
    onBatch?.(unique.length - missing.length + start + batch.length, unique.length);
  }
  return { status: 'ok', vectors };
}
