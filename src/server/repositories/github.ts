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
  repository(owner: string, name: string): Promise<GithubRepository>;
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

export function createGithubClient({
  fetch: fetchImpl = globalThis.fetch,
  token = loadConfig().github.token,
  baseUrl = 'https://api.github.com',
  timeoutMs = 15_000,
  budget = createRateBudget(),
}: GithubClientOptions = {}): GithubClient {
  async function get(path: string, signal?: AbortSignal, invalidJson = bad): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'repo-master',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const waitUntil = budget.acquire();
    if (waitUntil !== undefined) throw new GithubError('The GitHub API rate limit was reached.', 429, true, waitUntil);
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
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
    const limited =
      response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    if (limited) {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      const wait = Number(response.headers.get('retry-after'));
      const resetAt = reset > 0 ? reset : wait > 0 ? Math.ceil(Date.now() / 1000) + wait : undefined;
      throw new GithubError('The GitHub API rate limit was reached.', 429, true, resetAt);
    }
    if (response.status === 404) throw missing();
    throw new GithubError(`GitHub request failed (${response.status}).`, response.status, response.status >= 500);
  }

  const repo = (owner: string, name: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  return {
    status: () => ({ authenticated: !!token, ...budget.status() }),

    async repository(owner, name) {
      const body = object(await get(repo(owner, name), undefined, unverified), unverified);
      if (body.private === true || body.visibility === 'private' || body.visibility === 'internal') throw missing();
      if (body.private !== false || (Object.hasOwn(body, 'visibility') && body.visibility !== 'public')) throw unverified();
      return {
        owner: text(object(body.owner, unverified).login, unverified),
        name: text(body.name, unverified),
        defaultBranch: text(body.default_branch, unverified),
      };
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
