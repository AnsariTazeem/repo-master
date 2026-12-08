# Repo Master

Repo Master helps a developer catch up on a fast-moving codebase. Pick a merged pull request from any public GitHub repository, and it shows what landed, how it fits into the system, and which other code it may affect.

## Workflow

Add a public GitHub repository, choose one of its merged pull requests, and read what changed. Then ask questions about the code and get answers that cite their evidence.

## Input

A public GitHub repository URL, an optional branch, and the merged pull requests on that branch. Each merge is resolved to the commit before it and the commit where it landed.

## Action

Repo Master reads the changed files from Git and indexes the TypeScript sources around them. It then walks the resulting dependency graph from each changed symbol to find the code that depends on it.

## Proof

Every dependent is listed with the path of imports and calls that leads to it, including file, line range and revision. Files in languages without symbol support stay file-level and are labelled that way.

## Quick start

Requirements: Node.js at the version in `.nvmrc`, and Git.

```sh
npm ci
npm run build
npm start
```

Open http://127.0.0.1:3001, choose Add repository, and enter a GitHub URL with an optional branch. Pick a merged pull request, read the Overview, Impact and Diff views, and ask a question about the change.

The same import is available through the API:

```sh
curl -X POST http://127.0.0.1:3001/api/repositories \
  -H 'content-type: application/json' \
  -d '{"url": "https://github.com/<owner>/<name>", "branch": "<branch>"}'
```

An import fetches only the commits each merge needs, as commits and trees without file contents. When a merge is first opened, it fetches the contents of its changed files and its index scope, within the limits below, and indexes them. Files left out by the limits are listed in the merge's coverage. Repository code is never run. `GITHUB_TOKEN` is optional and is read from the environment. It raises the GitHub API rate limit.

## How it works

- Landed-range resolution finds the commits a merge brought in. It handles merge commits, squash merges and rebase merges, and falls back to the submitted patch when the landed range cannot be proven.
- A revision-pinned TypeScript index records symbols, imports and calls for one commit, so results always refer to a fixed revision.
- Impact traversal walks the graph from changed symbols up to a fixed depth. Each dependent comes with the evidenced path that reaches it.
- Retrieval ranks evidence for a question using exact matches, keyword matches and graph neighbours.
- When `SIE_API_KEY` is set, the ranked evidence can be reranked with Superlinked SIE. Without it, the keyword ranking is used.
- Answers cite the evidence they use, and each answer has an action log that lists the steps taken.

## Command line

- `npm run index -- <owner/name> <commit-sha>` indexes one commit of a repository that is already in local Git data.
- `npm run eval:retrieval [-- --ranker sie]` reports retrieval quality for the baseline ranker, or for SIE reranking when `--ranker sie` is given.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address the server listens on. |
| `PORT` | `3001` | Port the server listens on. |
| `REPO_MASTER_DATA` | `.cache/data/repo-master.db` | Path of the SQLite database. |
| `REPO_MASTER_GIT_ROOT` | `.cache/git` | Directory for local Git data. |
| `REPO_MASTER_FETCH_BASE` | `https://github.com/` | Remote prefix used when fetching pinned revisions. |
| `REPO_MASTER_FETCH_BYTES` | `67108864` (64 MiB) | Largest total size of file contents fetched for one merge. |
| `REPO_MASTER_FETCH_FILES` | `4000` | Largest number of files fetched for one merge. |
| `REPO_MASTER_INDEX_BUDGET` | `600` | Maximum number of files `npm run index` reads for one commit. |
| `GITHUB_TOKEN` | unset | GitHub API token for imports. Without it GitHub allows 60 API calls per hour; with it, 5,000. The server logs at startup whether a token is configured, never its value. |
| `SIE_API_KEY` | unset | Enables reranking with Superlinked SIE. |
| `SIE_RERANK_MODEL` | `Qwen/Qwen3-Reranker-0.6B` | Model used for reranking. |
| `SIE_BASE_URL` | `https://api.superlinked.com` | Endpoint used for reranking. |

## API

- `GET /api/health` returns the server status and `github: { authenticated, remaining, resetAt }`: whether a token is configured, the API calls left in the current window and when it resets. The token itself is never returned.
- `GET /api/repositories` lists repositories.
- `POST /api/repositories` imports a repository from a GitHub URL and optional branch.
- `GET /api/repositories/:owner/:name/merges` lists the merges of a repository.
- `GET /api/repositories/:owner/:name/merges/:number/inventory` lists the files a merge changed.
- `GET /api/repositories/:owner/:name/merges/:number/overview` returns the grouped overview of a merge.
- `GET /api/repositories/:owner/:name/merges/:number/impact` returns the dependents of the changed symbols.
- `GET /api/repositories/:owner/:name/merges/:number/files` returns the patch of a changed file.
- `GET /api/repositories/:owner/:name/source` returns a source range at a revision.
- `POST /api/retrieve` ranks evidence for a question.
- `POST /api/chat` answers a question with cited evidence.
- `GET /api/chat/:id/log` returns the action log of an answer.

## Hosting the web client on Vercel

Import the repository on Vercel. `vercel.json` builds only the client with `npx vite build` and serves `dist/client` over HTTPS. Routing middleware in `proxy.ts` forwards `/api/*` to the backend server, streaming the response back unchanged, and lets every other path fall through to the static files and `index.html`. Set two environment variables in the Vercel project: `ORIGIN_SECRET` and `BACKEND_ORIGIN`, the backend address as `http` or `https` with no path and no trailing slash (for example `BACKEND_ORIGIN=https://backend.example.com`). Use an `https` backend so the secret is not sent in clear text between Vercel and the server. The middleware sends its value in the `x-origin-secret` header on every forwarded request and passes the visitor address in `x-real-ip`. The middleware asks the backend for an uncompressed body and removes `content-encoding`, `content-length` and hop-by-hop headers from the response. It answers `503` when `ORIGIN_SECRET` or `BACKEND_ORIGIN` is missing or invalid, `502` when the backend is unreachable, and `504` when a call exceeds 120 seconds.

On the server, reject requests whose `x-origin-secret` header does not match, and pass the visitor address through. With nginx:

```nginx
location /api/ {
    if ($http_x_origin_secret != "<your origin secret>") { return 403; }
    proxy_set_header X-Real-IP $http_x_real_ip;
    proxy_pass http://127.0.0.1:3001;
}
```

Start the server with `REPO_MASTER_TRUST_PROXY=x-real-ip` so rate limits apply per visitor.

## Known limits

- Symbol-level impact covers TypeScript and JavaScript. Other languages stay file-level.
- Indexing reads a bounded set of files near the change. Files left out, unresolved imports and dynamic imports are reported as coverage gaps.
- Analysis is static. Runtime wiring such as dynamic dispatch is not seen.
- Only public GitHub repositories can be imported.
- Imports share the GitHub API rate limit. When few calls are left, imports wait in the queue instead of failing, the page shows "Waiting for GitHub until HH:MM", and they resume automatically after the reset. Set `GITHUB_TOKEN` to raise the limit from 60 to 5,000 calls per hour.
- Reranking needs `SIE_API_KEY` and network access. Without them only the keyword ranking is available.

## Development and testing

```sh
npm run verify            # typecheck, tests and build
npm run examples:prepare  # fetch and index the reference merges
npm run check:clean-start # start from an empty data directory and check the server
```

The reference merges are pinned merges from public repositories used by the test suite and the clean-start check.

## License

MIT. See `LICENSE`.
