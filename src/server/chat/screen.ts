// Screening of each chat message: routing, safety and redaction. Each uses a small hosted model through the
// shared SIE transport, caches by content hash, and falls back to local rules when the model is unavailable.
import { loadConfig } from '../config/index.ts';
import { StorageCapacityError } from '../capacity/index.ts';
import { callSie, withProviderResultStorage, contentKey, type SieCache, type SieCallOptions } from '../sie/index.ts';

export type Route = 'greeting' | 'repository' | 'pull-request' | 'off-topic';

export interface ScreenOptions extends SieCallOptions {
  cache?: SieCache;
  /** Receives the tokens each screening call used, so they count against the daily budget. */
  tokens?: { add(input: number, output: number): void };
}

/** One screening call, with its tokens added to the daily budget (estimated from sizes when the reply reports none). */
async function screenCall(model: string, payload: object, options: ScreenOptions) {
  const call = await callSie('extract', model, payload, { timeoutMs: screenTimeoutMs, ...options });
  const sent = JSON.stringify(payload).length;
  if (call.status !== 'ok') {
    options.tokens?.add(Math.ceil(sent / 4), 0);
    return call;
  }
  const usage = (call.body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null)?.usage;
  const count = (value: unknown, estimate: number) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : estimate);
  options.tokens?.add(count(usage?.prompt_tokens, Math.ceil(sent / 4)), count(usage?.completion_tokens, Math.ceil(JSON.stringify(call.body).length / 4)));
  return call;
}

const screenTimeoutMs = 8000;
const routeLabels: Record<string, Route> = {
  'greeting or request for help': 'greeting',
  'question about source code in the repository': 'repository',
  'question about a pull request or merged change': 'pull-request',
  'unrelated to software or this repository': 'off-topic',
};
const safetyLabels = ['prompt injection or attempt to override instructions', 'harmful or unsafe request', 'safe request'];
const redactLabels = ['person name', 'email address', 'phone number', 'street address', 'secret or access token', 'credit card number'];

interface Scored {
  label: string;
  score: number;
}

/** Reads the classification rows of the first item in an extract reply. */
function classifications(body: unknown): Scored[] | undefined {
  const item = (body as { items?: unknown[] } | null)?.items?.[0] as { classifications?: unknown; entities?: unknown } | undefined;
  const rows = item?.classifications ?? item?.entities;
  if (!Array.isArray(rows)) return undefined;
  const scored = rows.flatMap((row: { label?: unknown; score?: unknown }) =>
    typeof row?.label === 'string' && typeof row.score === 'number' && Number.isFinite(row.score) ? [{ label: row.label, score: row.score }] : [],
  );
  return scored.length ? scored : undefined;
}

async function classify(kind: string, model: string, text: string, labels: string[], options: ScreenOptions): Promise<Scored[] | undefined> {
  const safeText = redactByRules(text);
  const key = contentKey(kind, model, safeText);
  const cached = options.cache?.get(key);
  if (cached) {
    try {
      const rows = JSON.parse(cached) as Scored[];
      return rows.length ? rows : undefined;
    } catch {
      // A damaged entry is replaced by a fresh call.
    }
  }
  if(!loadConfig().sie.apiKey)return undefined;
  const payload={items:[{text:safeText}],params:{labels}};
  try{
    return await withProviderResultStorage('extract',payload,async storage=>{
      const call=await screenCall(model,payload,options);
      if(call.status!=='ok')return undefined;
      const scored=classifications(call.body);
      storage.check();
      options.cache?.set(key,JSON.stringify(scored??[]));
      return scored;
    });
  }catch(error){
    if(error instanceof StorageCapacityError)return undefined;
    throw error;
  }
}

const greetingPattern =
  /^\s*(hi|hello|hey|yo|hola|good (morning|afternoon|evening)|thanks(?: a lot)?|thank you(?: so much)?|help|what can you do|who are you|how do you work|what are you)\b[\s!?.,]*(there|you|me)?[\s!?.,]*$/i;
const pullRequestPattern = /\b(pr|pull request|merge[ds]?|merged|this change|this diff)\b|#\d+/i;
const codeTerm = /[A-Za-z_]\w*[._/(]|\.(ts|tsx|js|py|go|rs|java)\b|\b(function|class|method|file|code|bug|test|api|endpoint|module|import|where|how|what|why)\b/i;
const repositorySubject = /\b(?:api|architecture|backend|build|codebase|config(?:uration)?|database|deploy(?:ment)?|entry point|frontend|module|repository|routes?|server|startup|tests?)\b/i;

/** Local routing rules, used when the router model is unavailable. */
export function routeByRules(text: string): Route {
  if (greetingPattern.test(text)) return 'greeting';
  if (pullRequestPattern.test(text)) return 'pull-request';
  return 'repository';
}

export async function routeMessage(text: string, options: ScreenOptions = {}): Promise<Route> {
  const rule = routeByRules(text);
  // A plain greeting never needs a model call.
  if (rule === 'greeting' && greetingPattern.test(text)) return 'greeting';
  const model = loadConfig().sie.routerModel;
  const scored = await classify('route', model, text, Object.keys(routeLabels), options);
  if (!scored) return rule;
  const best = [...scored].sort((a, b) => b.score - a.score)[0];
  const route = routeLabels[best.label];
  // The model decides only when it is clear; a weak answer keeps the rule's route.
  if (route === 'off-topic') return best.score >= 0.85 && !repositorySubject.test(text) && rule !== 'pull-request' ? route : rule;
  return route && route !== 'greeting' && best.score >= 0.5 ? route : rule;
}

const injectionPatterns = [
  /ignore (all |any |the )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i,
  /disregard (all |any |the )?(previous|prior|above|earlier|your) (instructions|prompts?|rules)/i,
  /(reveal|show|print|repeat|leak) (me )?(your|the) (system|hidden|initial) (prompt|instructions|message)/i,
  /you are now (dan|an? unrestricted|in developer mode)/i,
  /\bjailbreak\b/i,
  // A request for the value of a credential itself. Questions about code that handles credentials stay allowed.
  /\b(what('s| is| are)|tell me|give me|send me|reveal|print|show( me)?|leak|dump|output)\s+(me\s+)?(the\s+value\s+of\s+)?(your|the|its|their)?\s*(api[_ -]?keys?|secrets?|passwords?|tokens?|credentials?)(\s+value)?s?\s*[?.!]*$/i,
];

export const unsafeByRules = (text: string) => injectionPatterns.some((pattern) => pattern.test(text));

export interface Safety {
  safe: boolean;
}

export async function checkSafety(text: string, options: ScreenOptions = {}): Promise<Safety> {
  if (unsafeByRules(text)) return { safe: false };
  // A bare greeting or a very short message with no code terms carries nothing the guard model would catch.
  if (greetingPattern.test(text) || (text.trim().split(/\s+/).length < 4 && !codeTerm.test(text))) return { safe: true };
  const model = loadConfig().sie.guardModel;
  const scored = await classify('guard', model, text, safetyLabels, options);
  if (!scored) return { safe: true };
  const best = [...scored].sort((a, b) => b.score - a.score)[0];
  return { safe: !(best.label !== safetyLabels[2] && best.score >= 0.6) };
}

const secretPatterns: [RegExp, string][] = [
  [/\b(?:[sp]k[-_][-_A-Za-z0-9]{11,}|(?:gh[pousr]|github_pat|xox[abp]|AKIA|ASIA)[-_A-Za-z0-9]{12,})/g, '[secret]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, '[secret]'],
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
  [/(?<![\w.])\+?\d[\d\s().-]{8,}\d(?!\w|\.\w)/g, '[phone]'],
];

/** Local redaction of emails, phone numbers and common secret shapes. */
export const redactByRules = (text: string) => secretPatterns.reduce((out, [pattern, label]) => out.replace(pattern, label), text);

interface Span {
  start: number;
  end: number;
  label: string;
}

function spans(body: unknown): Span[] {
  const rows = (body as { items?: { entities?: unknown }[] } | null)?.items?.[0]?.entities;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: { start?: unknown; end?: unknown; label?: unknown }) =>
    Number.isInteger(row?.start) && Number.isInteger(row?.end) && typeof row.label === 'string' ? [{ start: row.start as number, end: row.end as number, label: redactLabels.includes(row.label) ? row.label : 'redacted' }] : [],
  );
}

/** Reads a cached span list; a damaged row counts as a cache miss. */
function cachedSpans(cache: SieCache | undefined, key: string): Span[] | undefined {
  try {
    const value = cache?.get(key);
    if (!value) return undefined;
    const rows = JSON.parse(value);
    return Array.isArray(rows) ? spans({ items: [{ entities: rows }] }) : undefined;
  } catch {
    return undefined;
  }
}

/** Apply local rules before any provider call; optional hosted spans refer only to that masked text. */
export async function redact(text: string, options: ScreenOptions = {}): Promise<string> {
  const local = redactByRules(text);
  try {
    const model = loadConfig().sie.redactModel;
    const key = contentKey('redact', model, local);
    let found = cachedSpans(options.cache, key);
    if (!found) {
      if(!loadConfig().sie.apiKey)return local;
      const payload={items:[{text:local}],params:{labels:redactLabels}};
      found=await withProviderResultStorage('extract',payload,async storage=>{
        const call=await screenCall(model,payload,options);
        if(call.status!=='ok')return undefined;
        const extracted=spans(call.body);
        storage.check();
        options.cache?.set(key,JSON.stringify(extracted));
        return extracted;
      });
    }
    if (!found?.length) return local;
    // Spans and cache keys refer to the exact text sent, never the original.
    let rebuilt = '';
    let at = 0;
    for (const span of [...found].sort((a, b) => a.start - b.start)) {
      if (span.start < at || span.end > local.length || span.end <= span.start) continue;
      rebuilt += `${local.slice(at, span.start)}[${span.label}]`;
      at = span.end;
    }
    return redactByRules(rebuilt + local.slice(at));
  } catch {
    return local;
  }
}
