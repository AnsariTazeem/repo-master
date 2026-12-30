import { isRepositoryNamePair } from './repository-url.ts';
import { loadConfig } from '../config/index.ts';
import { createRateBudget, type RateBudget, type RateBudgetStatus } from './rate-budget.ts';

const sha = /^[a-f0-9]{40}$/;

export class GithubError extends Error {
  readonly status: number;
  /** True when trying again later may succeed. */
  readonly retryable: boolean;
  /** Unix epoch seconds when the rate limit resets; present on rate-limit responses. */
  readonly resetAt?: number;
  constructor(message: string, status: number, retryable: boolean, resetAt?: number) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.resetAt = resetAt;
  }
}

export interface GithubRepository {
  /** Immutable public identity, present for anonymously verified imports. */
  upstreamId?: number;
  owner: string;
  name: string;
  defaultBranch: string;
}

export interface MergedPull {
  number: number;
  mergedAt: string;
  title?: string;
  author?: string;
  /** Merge commit reported by the pull list, when present. */
  mergeCommitSha?: string;
  baseSha?: string;
  headSha?: string;
}

/** Narrows a merged pull request listing to one side of what is already known. */
export interface MergedPullWindow {
  /** Only pulls merged strictly before this one, newest first. */
  olderThan?: { mergedAt: string; number: number };
  /** Only pulls merged at or after this time. */
  since?: string;
}

export interface PullDetail {
  baseBranch?: string;
  title?: string;
  author?: string;
  number: number;
  url: string;
  mergedAt: string;
  /** Number of commits on the pull request branch. */
  commits: number;
  mergeCommit?: string;
  baseSha: string;
  headSha: string;
}

export interface CommitInfo {
  sha: string;
  parents: string[];
  subject: string;
}

export interface GithubClient {
  /** Resolves only when GitHub explicitly identifies the repository as public. */
  repository(owner: string, name: string, signal?: AbortSignal): Promise<GithubRepository>;
  branchExists(owner: string, name: string, branch: string): Promise<boolean>;
  mergedPulls(owner: string, name: string, branch: string, limit: number, window?: MergedPullWindow): Promise<MergedPull[]>;
  /** The calls below stop when the optional signal aborts. */
  pull(owner: string, name: string, number: number, signal?: AbortSignal): Promise<PullDetail>;
  commit(owner: string, name: string, revision: string, signal?: AbortSignal): Promise<CommitInfo>;
  pullCommits(owner: string, name: string, number: number, signal?: AbortSignal): Promise<CommitInfo[]>;
  /** Whether a token is configured and what the last responses reported about the rate limit. */
  status?(): { authenticated: boolean } & RateBudgetStatus;
}

export interface GithubClientOptions {
  fetch?: typeof fetch;
  /** Optional token; sent only as an authorization header. */
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Budget shared by every request; a private one is used when omitted. */
  budget?: RateBudget;
}

const bad = () => new GithubError('GitHub returned an unexpected response.', 502, false);
const missing = () => new GithubError('Not found on GitHub. The repository must be public.', 404, false);
const unverified = () => new GithubError('GitHub could not confirm the repository details. Try again later.', 502, true);
const object = (value: unknown, invalid = bad): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
};
const text = (value: unknown, invalid = bad) => {
  if (typeof value !== 'string' || !value) throw invalid();
  return value;
};
const commitId = (value: unknown) => {
  const id = text(value);
  if (!sha.test(id)) throw bad();
  return id;
};

function toCommit(value: unknown): CommitInfo {
  const body = object(value);
  const message = typeof object(body.commit).message === 'string' ? (object(body.commit).message as string) : '';
  if (!Array.isArray(body.parents)) throw bad();
  return {
    sha: commitId(body.sha),
    parents: body.parents.map((parent) => commitId(object(parent).sha)),
    subject: message.split('\n', 1)[0],
  };
}

type PublicRepository = GithubRepository & { upstreamId: number };
type ClientFor<R extends GithubRepository> = Omit<GithubClient, 'repository'> & {
  repository(owner: string, name: string, signal?: AbortSignal): Promise<R>;
};

/** All metadata and content reads for a verified import are anonymous, even if a server token exists. */
export function createPublicGithubClient(options: Omit<GithubClientOptions, 'token'> = {}): ClientFor<PublicRepository> {
  return buildClient({ ...options, token: undefined }, true, (body, identity, owner, name) => {
    const id = body.id;
    if (body.visibility !== 'public' || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw unverified();
    const slug = identity.owner + '/' + identity.name;
    if (!isRepositoryNamePair(identity.owner, identity.name)) throw unverified();
    if (Object.hasOwn(body, 'full_name') && (typeof body.full_name !== 'string' || body.full_name.toLowerCase() !== slug.toLowerCase())) throw unverified();
    if (slug.toLowerCase() !== (owner + '/' + name).toLowerCase()) throw missing();
    return { ...identity, upstreamId: id };
  });
}

export function createGithubClient(options: GithubClientOptions = {}): GithubClient {
  return buildClient({ ...options, token: options.token ?? loadConfig().github.token }, false, (_body, identity) => identity);
}

/** A primary limit and a secondary pause are independent. Ignore an unrelated primary
 * reset when the primary quota isn't exhausted, and never shorten a retry-after interval. */
function anonymousPause(headers: Headers): number {
  const now = Math.ceil(Date.now() / 1000);
  const whole = (name: string) => {
    const value = headers.get(name);
    return value && /^[0-9]{1,12}$/.test(value) ? Number(value) : 0;
  };
  const retry = whole('retry-after');
  const reset = headers.get('x-ratelimit-remaining') === '0' ? whole('x-ratelimit-reset') : 0;
  const until = Math.max(retry > 0 ? now + retry : 0, reset);
  return until > now ? until : now + 60;
}

// Bound each anonymous metadata body independently of the existing
// request-credit bookkeeping. No new aggregate admission policy here.
const maxPublicBodyBytes = 16 * 1024 * 1024;
const maxPublicBodyReads = 65_536;
const maxPublicRequestMs = 15_000;
const publicTransportUnavailable = () => new GithubError('GitHub could not be reached.', 503, true);
const publicBodyUnavailable = () => new GithubError('The GitHub response did not finish. Try again later.', 503, true);
type PublicBodyContext = { readonly signal: AbortSignal; check(): void; abort(): void };

/** Interrupt one blocked reader read, but leave the owning operation
 * responsible for actual cancellation settlement and its final reservation. */
function awaitPublicRead<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true; signal.removeEventListener('abort', interrupted); return true;
    };
    const interrupted = () => { if (finish()) reject(publicTransportUnavailable()); };
    signal.addEventListener('abort', interrupted, { once: true });
    if (signal.aborted) interrupted();
    void work.then(value => { if (finish()) resolve(value); }, error => { if (finish()) reject(error); });
  });
}

async function cancelPublicBody(response: Response): Promise<void> {
  // A rejected cancellation still settled its owned Promise. Preserve the
  // sanitized response status, never its cancellation error. The trusted
  // Fetch stream boundary is not a claim of OS-level transport accounting.
  try { await response.body?.cancel(); } catch { /* hidden cancellation failure */ }
}

/** Only a complete 200 anonymous JSON body can reach the existing DTO parser.
 * Actual decoded bytes, not the compressed Content-Length, govern the limit.
 * Ownership persists until the reader and any cancellation have settled. */
async function readPublicJson(response: Response, context: PublicBodyContext, invalidJson: () => GithubError): Promise<unknown> {
  const body = response.body, declared = response.headers.get('content-length');
  if (!body) throw invalidJson();
  if (declared !== null && (!/^\d{1,10}$/.test(declared) || Number(declared) > maxPublicBodyBytes)) {
    await cancelPublicBody(response); context.check(); throw publicBodyUnavailable();
  }
  const encoding = response.headers.get('content-encoding');
  const identity = encoding === null || encoding.trim().toLowerCase() === 'identity';
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try { context.check(); reader = body.getReader(); }
  catch { await cancelPublicBody(response); context.check(); throw publicTransportUnavailable(); }
  let complete = false;
  try {
    // Small responses do not allocate the full maximum up front.
    let data = new Uint8Array(Math.max(1, Math.min(8_192, declared === null ? 8_192 : Number(declared))));
    let length = 0, reads = 0;
    for (;;) {
      context.check();
      let part: ReadableStreamReadResult<Uint8Array>;
      try { part = await awaitPublicRead(reader.read(), context.signal); }
      catch { throw publicTransportUnavailable(); }
      context.check();
      if (part.done) { complete = true; break; }
      const value = part.value;
      if (!(value instanceof Uint8Array) || ++reads > maxPublicBodyReads || value.byteLength > maxPublicBodyBytes - length)
        throw publicBodyUnavailable();
      const size = length + value.byteLength;
      if (size > data.byteLength) {
        const grown = new Uint8Array(Math.min(maxPublicBodyBytes, Math.max(size, data.byteLength * 2)));
        grown.set(data.subarray(0, length)); data = grown;
      }
      data.set(value, length); length = size;
    }
    if (identity && declared !== null && length !== Number(declared)) throw publicBodyUnavailable();
    context.check();
    let value: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, length));
      value = JSON.parse(text);
    } catch { throw invalidJson(); }
    context.check();
    return value;
  } finally {
    if (!complete) {
      try { await reader.cancel(); } catch { /* hidden cancellation failure */ }
    }
    try { reader.releaseLock(); } catch { context.abort(); }
  }
}

function buildClient<R extends GithubRepository>(
  { fetch: fetchImpl = globalThis.fetch, token, baseUrl = 'https://api.github.com', timeoutMs = 15_000, budget = createRateBudget() }: GithubClientOptions,
  publicOnly: boolean,
  checked: (body: Record<string, unknown>, identity: GithubRepository, owner: string, name: string) => R,
): ClientFor<R> {
  // Shared by every method of the process-wide public transport, not by slug or job.
  // The authenticated legacy client retains its original budget behavior.
  let pauseUntil = 0;
  const paused = () => publicOnly && Date.now() < pauseUntil * 1000;
  const limitError = (until: number) => new GithubError('The GitHub API rate limit was reached.', 429, true, until);
  /** Anonymous metadata operations keep their existing per-client quota and
   * shared pause, but release credit reservation only on actual transport,
   * body and cleanup settlement. The visibility checker already owns its own
   * outward deadline; returning a caller-raced promise here would regress
   * exact-key transport retention. */
  async function getPublicOwned(path: string, headers: Record<string, string>, signal: AbortSignal | undefined,
    invalidJson: () => GithubError): Promise<unknown> {
    if (paused()) throw limitError(pauseUntil);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || signal?.aborted) throw publicTransportUnavailable();
    const address = baseUrl + path;
    let expectedUrl: string;
    try { expectedUrl = new URL(address).href; } catch { throw publicTransportUnavailable(); }
    const waitUntil = budget.acquire();
    if (waitUntil !== undefined) throw limitError(waitUntil);
    let response: Response | undefined, bodyOwned = false, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const controller = new AbortController();
      const duration = Math.min(timeoutMs, maxPublicRequestMs);
      const effective = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const deadline = performance.now() + duration;
      timer = setTimeout(() => controller.abort(), duration);
      const context: PublicBodyContext = {
        signal: effective,
        check() {
          if (performance.now() >= deadline) controller.abort();
          if (effective.aborted) throw publicTransportUnavailable();
        },
        abort() { controller.abort(); },
      };
      const discard = async () => {
        if (response && !bodyOwned) { bodyOwned = true; await cancelPublicBody(response); }
      };
      try {
        context.check();
        response = await fetchImpl(address, { headers, redirect: 'manual', cache: 'no-store', credentials: 'omit', signal: effective });
        // A faulty follow/foreign response cannot supply trusted quota or
        // public visibility evidence. Native manual fetch returns the
        // requested URL; local injected Response fixtures can have empty URL.
        let trusted = !response.redirected;
        if (trusted && response.url) {
          try { trusted = new URL(response.url).href === expectedUrl; } catch { trusted = false; }
        }
        if (!trusted) { await discard(); throw unverified(); }
        // Header observation and actual upstream pause precede any delayed
        // body cancellation, including a late response after caller abort.
        budget.record(response.headers);
        const secondaryLimit = response.status === 403 && /^[0-9]{1,8}$/.test(response.headers.get('retry-after') ?? '');
        const limited = response.status === 429 || secondaryLimit || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
        if (limited) {
          pauseUntil = Math.max(pauseUntil, anonymousPause(response.headers));
          await discard(); throw limitError(pauseUntil);
        }
        if (response.status >= 300 && response.status < 400) { await discard(); throw unverified(); }
        context.check();
        if (response.status === 200) {
          bodyOwned = true;
          const body = await readPublicJson(response, context, invalidJson);
          context.check();
          return body;
        }
        await discard();
        // A timed-out observation is unavailable, never a stale 404/denial.
        context.check();
        if (response.ok) throw publicBodyUnavailable();
        if (response.status === 404) throw missing();
        throw new GithubError(`GitHub request failed (${response.status}).`, response.status, response.status >= 500);
      } catch (error) {
        if (error instanceof GithubError) throw error;
        throw publicTransportUnavailable();
      } finally {
        await discard();
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      budget.release();
    }
  }
  async function get(path: string, signal?: AbortSignal, invalidJson = bad): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'repo-master',
    };
    if (publicOnly) {
      headers['cache-control'] = 'no-cache';
      return getPublicOwned(path, headers, signal, invalidJson);
    }
    // Legacy authenticated/unbound behavior remains unchanged.
    if (token) headers.authorization = `Bearer ${token}`;
    const waitUntil = budget.acquire();
    if (waitUntil !== undefined) throw limitError(waitUntil);
    let response: Response;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(`${baseUrl}${path}`, {
        headers,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch {
      throw new GithubError('GitHub could not be reached.', 503, true);
    } finally {
      budget.release();
    }
    budget.record(response.headers);
    if (response.ok) {
      try {
        return await response.json();
      } catch {
        throw invalidJson();
      }
    }
    const limited = response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    if (limited) {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      const wait = Number(response.headers.get('retry-after'));
      const resetAt = reset > 0 ? reset : wait > 0 ? Math.ceil(Date.now() / 1000) + wait : undefined;
      throw new GithubError('The GitHub API rate limit was reached.', 429, true, resetAt);
    }
    if (response.status === 404) throw missing();
    throw new GithubError(`GitHub request failed (${response.status}).`, response.status, response.status >= 500);
  }

  const repo = (owner: string, name: string) => {
    if (publicOnly && !isRepositoryNamePair(owner, name)) throw missing();
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  };

  return {
    status: () => {
      const state = budget.status();
      return {
        authenticated: !!token,
        ...(paused() ? { remaining: 0, resetAt: Math.max(state.remaining === 0 ? state.resetAt ?? 0 : 0, pauseUntil) } : state),
      };
    },

    async repository(owner, name, signal) {
      const body = object(await get(repo(owner, name), signal, unverified), unverified);
      if (body.private === true || body.visibility === 'private' || body.visibility === 'internal') throw missing();
      if (body.private !== false || (Object.hasOwn(body, 'visibility') && body.visibility !== 'public')) throw unverified();
      return checked(body, {
        owner: text(object(body.owner, unverified).login, unverified),
        name: text(body.name, unverified),
        defaultBranch: text(body.default_branch, unverified),
      }, owner, name);
    },

    async branchExists(owner, name, branch) {
      try {
        await get(`${repo(owner, name)}/branches/${branch.split('/').map(encodeURIComponent).join('/')}`);
        return true;
      } catch (error) {
        if (error instanceof GithubError && error.status === 404) return false;
        throw error;
      }
    },

    async mergedPulls(owner, name, branch, limit, window = {}) {
      const { olderThan, since } = window;
      const maxPages = olderThan ? 50 : 5;
      const found: MergedPull[] = [];
      // A small request returns one small page so its first results arrive quickly.
      const perPage = limit <= 10 ? 10 : 100;
      for (let page = 1; page <= maxPages && found.length < limit; page += 1) {
        const query = `state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=${perPage}&page=${page}`;
        const body = await get(`${repo(owner, name)}/pulls?${query}`);
        if (!Array.isArray(body)) throw bad();
        let recent = false;
        for (const item of body) {
          const pull = object(item);
          const updatedAt = typeof pull.updated_at === 'string' ? pull.updated_at : undefined;
          if (!since || !updatedAt || updatedAt >= since) recent = true;
          if (typeof pull.merged_at !== 'string' || !Number.isSafeInteger(pull.number)) continue;
          if (since && pull.merged_at < since) continue;
          if (olderThan) {
            const before = pull.merged_at.localeCompare(olderThan.mergedAt) || (pull.number as number) - olderThan.number;
            if (before >= 0) continue;
          }
          const shaOf = (value: unknown) => (typeof value === 'string' && sha.test(value) ? value : undefined);
          const login = pull.user === null || pull.user === undefined ? undefined : object(pull.user).login;
          found.push({
            number: pull.number as number,
            mergedAt: pull.merged_at,
            ...(typeof pull.title === 'string' ? { title: pull.title } : {}),
            ...(typeof login === 'string' && login ? { author: login } : {}),
            mergeCommitSha: shaOf(pull.merge_commit_sha),
            baseSha: shaOf(object(pull.base ?? {}).sha),
            headSha: shaOf(object(pull.head ?? {}).sha),
          });
        }
        if (body.length < perPage || !recent) break;
      }
      return found.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || b.number - a.number).slice(0, limit);
    },

    async pull(owner, name, number, signal) {
      const body = object(await get(`${repo(owner, name)}/pulls/${number}`, signal));
      if (body.merged_at === null) throw new GithubError(`PR #${number} has not been merged. Open this link after it merges.`, 422, false);
      if (typeof body.merged_at !== 'string' || !body.merged_at || (body.number !== undefined && body.number !== number)) throw bad();
      const base = object(body.base);
      const author = body.user && object(body.user).login;
      return {
        number,
        url: text(body.html_url),
        mergedAt: body.merged_at,
        ...(typeof base.ref === 'string' ? { baseBranch: base.ref } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof author === 'string' ? { author } : {}),
        commits: Number.isSafeInteger(body.commits) ? (body.commits as number) : 0,
        mergeCommit: typeof body.merge_commit_sha === 'string' && sha.test(body.merge_commit_sha) ? body.merge_commit_sha : undefined,
        baseSha: commitId(object(body.base).sha),
        headSha: commitId(object(body.head).sha),
      };
    },

    async commit(owner, name, revision, signal) {
      return toCommit(await get(`${repo(owner, name)}/commits/${commitId(revision)}`, signal));
    },

    async pullCommits(owner, name, number, signal) {
      const body = await get(`${repo(owner, name)}/pulls/${number}/commits?per_page=100`, signal);
      if (!Array.isArray(body)) throw bad();
      return body.map(toCommit);
    },
  };
}

/** The startup line saying whether a token is configured; it never contains the token. */
export const tokenNotice = (authenticated: boolean) =>
  authenticated
    ? 'GitHub token configured: up to 5,000 API calls per hour.'
    : 'No GitHub token configured: GitHub allows 60 API calls per hour. Set GITHUB_TOKEN for 5,000.';
