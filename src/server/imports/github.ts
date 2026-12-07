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
  /** SHA of the merge commit, when present in the provider response. */
  mergeCommitSha?: string;
  /** Number of commits on the branch. */
  commits?: number;
  /** SHA of the base commit at the time of merge. */
  baseSha?: string;
  /** SHA of the head commit on the branch. */
  headSha?: string;
}

export interface PullDetail {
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
  repository(owner: string, name: string): Promise<GithubRepository>;
  branchExists(owner: string, name: string, branch: string): Promise<boolean>;
  mergedPulls(owner: string, name: string, branch: string, limit: number): Promise<MergedPull[]>;
  pull(owner: string, name: string, number: number): Promise<PullDetail>;
  commit(owner: string, name: string, revision: string): Promise<CommitInfo>;
  pullCommits(owner: string, name: string, number: number): Promise<CommitInfo[]>;
}

export interface GithubClientOptions {
  fetch?: typeof fetch;
  /** Optional token; sent only as an authorization header. */
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

const bad = () => new GithubError('GitHub returned an unexpected response.', 502, false);
const object = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad();
  return value as Record<string, unknown>;
};
const text = (value: unknown) => {
  if (typeof value !== 'string' || !value) throw bad();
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
  token = process.env.GITHUB_TOKEN,
  baseUrl = 'https://api.github.com',
  timeoutMs = 15_000,
}: GithubClientOptions = {}): GithubClient {
  async function get(path: string): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'repo-master',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new GithubError('GitHub could not be reached.', 503, true);
    }
    if (response.ok) {
      try {
        return await response.json();
      } catch {
        throw bad();
      }
    }
    const limited =
      response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    if (limited) {
      const resetHeader = response.headers.get('x-ratelimit-reset');
      const resetAt = resetHeader ? Number(resetHeader) : undefined;
      throw new GithubError('The GitHub API rate limit was reached.', 429, true, resetAt);
    }
    if (response.status === 404) throw new GithubError('Not found on GitHub. The repository must be public.', 404, false);
    throw new GithubError(`GitHub request failed (${response.status}).`, response.status, response.status >= 500);
  }

  const repo = (owner: string, name: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  return {
    async repository(owner, name) {
      const body = object(await get(repo(owner, name)));
      if (body.private === true) throw new GithubError('Not found on GitHub. The repository must be public.', 404, false);
      return { owner: text(object(body.owner).login), name: text(body.name), defaultBranch: text(body.default_branch) };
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

    async mergedPulls(owner, name, branch, limit) {
      const found: MergedPull[] = [];
      for (let page = 1; page <= 5 && found.length < limit; page += 1) {
        const query = `state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=100&page=${page}`;
        const body = await get(`${repo(owner, name)}/pulls?${query}`);
        if (!Array.isArray(body)) throw bad();
        for (const item of body) {
          const pull = object(item);
          if (typeof pull.merged_at !== 'string' || !Number.isSafeInteger(pull.number)) continue;
          const mergeCommitSha = typeof pull.merge_commit_sha === 'string' && sha.test(pull.merge_commit_sha) ? pull.merge_commit_sha : undefined;
          const commits = Number.isSafeInteger(pull.commits) ? (pull.commits as number) : undefined;
          const baseObj = pull.base && typeof pull.base === 'object' ? pull.base as Record<string, unknown> : undefined;
          const baseSha = baseObj && typeof baseObj.sha === 'string' && sha.test(baseObj.sha) ? baseObj.sha : undefined;
          const headObj = pull.head && typeof pull.head === 'object' ? pull.head as Record<string, unknown> : undefined;
          const headSha = headObj && typeof headObj.sha === 'string' && sha.test(headObj.sha) ? headObj.sha : undefined;
          found.push({ number: pull.number as number, mergedAt: pull.merged_at, mergeCommitSha, commits, baseSha, headSha });
        }
        if (body.length < 100) break;
      }
      return found.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || b.number - a.number).slice(0, limit);
    },

    async pull(owner, name, number) {
      const body = object(await get(`${repo(owner, name)}/pulls/${number}`));
      if (typeof body.merged_at !== 'string') throw bad();
      return {
        number,
        url: text(body.html_url),
        mergedAt: body.merged_at,
        commits: Number.isSafeInteger(body.commits) ? (body.commits as number) : 0,
        mergeCommit: typeof body.merge_commit_sha === 'string' && sha.test(body.merge_commit_sha) ? body.merge_commit_sha : undefined,
        baseSha: commitId(object(body.base).sha),
        headSha: commitId(object(body.head).sha),
      };
    },

    async commit(owner, name, revision) {
      return toCommit(await get(`${repo(owner, name)}/commits/${commitId(revision)}`));
    },

    async pullCommits(owner, name, number) {
      const body = await get(`${repo(owner, name)}/pulls/${number}/commits?per_page=100`);
      if (!Array.isArray(body)) throw bad();
      return body.map(toCommit);
    },
  };
}
