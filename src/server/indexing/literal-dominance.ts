import { assertRequiredRepositoryFence } from '../access/index.ts';

export const fixedLiteralChunkSize = 2_000;
const maxPatterns = 32_768;
const maxPatternBytes = 2 * 1024 * 1024;
const maxStates = 131_072;
const maxSteps = 16 * 1024 * 1024;
const maxTermBytes = 4_096;
// A -e flag, NUL terminators and two pointers are included for every term.
// Eligible original AND compacted chunks must fit this conservative allowance.
const maxChunkArgumentBytes = 256 * 1024;
const checkpointSteps = 32_768;

// One cooperative, bounded in-memory plan per process. Contention simply uses
// the original native commands, without waiting or sharing any search result.
let planning = false;

/**
 * Case-sensitive non-word, nonempty printable ASCII fixed-literal OR only.
 * Backslash is deliberately left to the original native command across Git versions.
 * A term is unnecessary iff some strictly shorter original term occurs within
 * it. Following such witnesses must end at a retained term (length decreases).
 * No bodies, tree paths, Git objects or authority are acquired by this plan.
 */
export async function pruneLiteralPatterns(patterns: readonly string[]): Promise<string[] | undefined> {
  assertRequiredRepositoryFence();
  if (planning || !patterns.length || patterns.length > maxPatterns) return undefined;
  planning = true;
  try {
    const result = await buildPlan(patterns);
    assertRequiredRepositoryFence();
    return result;
  } finally {
    planning = false;
  }
}

async function buildPlan(patterns: readonly string[]): Promise<string[] | undefined> {
  let steps = 0, nextCheckpoint = checkpointSteps;
  const step = (count = 1) => (steps += count) <= maxSteps;
  const checkpoint = async () => {
    assertRequiredRepositoryFence();
    await new Promise<void>(resolve => setImmediate(resolve));
    assertRequiredRepositoryFence();
    nextCheckpoint = steps + checkpointSteps;
  };
  let total = 0, chunkBytes = 0;
  // Check every ORIGINAL byte/count before allocating the bounded trie.
  for (const [index, term] of patterns.entries()) {
    if (!step() || typeof term !== 'string' || !term.length || term.length > maxTermBytes) return undefined;
    if (index % fixedLiteralChunkSize === 0) chunkBytes = 0;
    total += term.length + 1;
    chunkBytes += term.length + 20;
    if (total > maxPatternBytes || chunkBytes > maxChunkArgumentBytes) return undefined;
    for (let i = 0; i < term.length; i++) {
      if (!step()) return undefined;
      const code = term.charCodeAt(i);
      if (code < 0x20 || code > 0x7e || code === 0x5c) return undefined;
      if (steps >= nextCheckpoint) await checkpoint();
    }
  }
  const capacity = Math.min(maxStates, total - patterns.length + 1);
  // Each non-root state has exactly one incoming edge. Sorted sparse sibling
  // lists avoid unbounded Maps or a dense states-by-alphabet transition table.
  // Five bounded Uint32 arrays and one Uint8 array, plus the tiny root table
  // and output references. Charge zero initialization to the work bound too.
  if (!step(capacity * 6 + 128)) return undefined;
  await checkpoint();
  const heads = new Uint32Array(capacity);
  const siblings = new Uint32Array(capacity);
  const labels = new Uint8Array(capacity);
  const shortest = new Uint32Array(capacity);
  const failures = new Uint32Array(capacity);
  const queue = new Uint32Array(capacity);
  const root = new Uint32Array(128);
  let states = 1;
  for (const term of patterns) {
    for (let i = 0, state = 0; i < term.length; i++) {
      if (!step()) return undefined;
      const code = term.charCodeAt(i);
      let previous = 0, child = heads[state];
      while (child && labels[child] < code) {
        if (!step()) return undefined;
        previous = child;
        child = siblings[child];
      }
      if (child && labels[child] === code) {
        state = child;
      } else {
        if (states === capacity) return undefined;
        const created = states++;
        labels[created] = code;
        siblings[created] = child;
        if (previous) siblings[previous] = created;
        else heads[state] = created;
        if (!state) root[code] = created;
        state = created;
      }
      if (i === term.length - 1) shortest[state] = term.length;
      if (steps >= nextCheckpoint) await checkpoint();
    }
  }

  // A failed work counter is distinct from a missing transition (zero).
  // One lookup has at most the fixed ASCII alphabet's sibling count.
  const transition = (state: number, code: number): number => {
    if (!step()) return -1;
    if (!state) return root[code];
    let child = heads[state];
    while (child && labels[child] < code) {
      if (!step()) return -1;
      child = siblings[child];
    }
    return child && labels[child] === code ? child : 0;
  };

  // Breadth-first fail links carry the shortest terminal literal ending at
  // each state, including proper suffixes. No output lists are materialized.
  let tail = 0;
  for (let child = heads[0]; child; child = siblings[child]) {
    if (!step()) return undefined;
    queue[tail++] = child;
    if (steps >= nextCheckpoint) await checkpoint();
  }
  for (let head = 0; head < tail; head++) {
    if (!step()) return undefined;
    const parent = queue[head];
    for (let child = heads[parent]; child; child = siblings[child]) {
      if (!step()) return undefined;
      const code = labels[child];
      let suffix = failures[parent], next = transition(suffix, code);
      if (next < 0) return undefined;
      while (!next && suffix) {
        if (!step()) return undefined;
        suffix = failures[suffix];
        next = transition(suffix, code);
        if (next < 0) return undefined;
        if (steps >= nextCheckpoint) await checkpoint();
      }
      failures[child] = next;
      const witness = shortest[next];
      if (witness && (!shortest[child] || witness < shortest[child])) shortest[child] = witness;
      queue[tail++] = child;
      if (steps >= nextCheckpoint) await checkpoint();
    }
  }
  if (tail !== states - 1) return undefined;

  // Every input term is itself a trie path. Its prefix states therefore exist
  // directly; their propagated terminals prove substrings at every offset.
  // Equal-self (including duplicate terms) is not a shorter witness.
  const retained: string[] = [];
  chunkBytes = 0;
  for (const term of patterns) {
    if (!step()) return undefined;
    let state = 0, dominated = false;
    for (let i = 0; i < term.length; i++) {
      if (!step()) return undefined;
      state = transition(state, term.charCodeAt(i));
      if (state <= 0) return undefined;
      if (steps >= nextCheckpoint) await checkpoint();
      if (shortest[state] && shortest[state] < term.length) {
        dominated = true;
        break;
      }
    }
    if (dominated) continue;
    if (retained.length % fixedLiteralChunkSize === 0) chunkBytes = 0;
    chunkBytes += term.length + 20;
    // Compaction may redistribute terms across chunks. Check it separately.
    if (chunkBytes > maxChunkArgumentBytes) return undefined;
    retained.push(term);
  }
  return retained.length ? retained : undefined;
}
