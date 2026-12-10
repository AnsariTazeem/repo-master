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
- After a merge is indexed, the background worker embeds the symbols and code chunks of its landed revision with `BAAI/bge-m3` (dense and sparse outputs). Vectors are stored in SQLite by content hash, so unchanged code is never embedded twice, and the number of chunks per repository is capped. Search then fuses the keyword matches with the nearest dense neighbours and the sparse matches by reciprocal rank fusion before the rerank. Until embeddings finish, or when SIE is unavailable, search uses the keyword ranking and the rerank alone.
- Answers cite the evidence they use, and each answer has an action log that lists the steps taken.

## Command line

- `npm run index -- <owner/name> <commit-sha>` indexes one commit of a repository that is already in local Git data.
- `npm run eval:retrieval [-- --ranker baseline|sie|hybrid]` reports recall@3 on the labeled questions for lexical search, rerank only (`sie`) and hybrid search with rerank (`hybrid`). Without `--ranker` it runs lexical search, and also the other two when `SIE_API_KEY` is set.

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
| `SIE_EMBED_MODEL` | `BAAI/bge-m3` | Model used to embed code and questions. |
| `SIE_OVERVIEW_MODEL` | `Qwen/Qwen3.8-27B-FP8` | Model that writes merged pull request summaries on the Overview tab. Each summary is cached per merge revision; without SIE or at a limit the computed overview is shown. |
| `SIE_DAILY_INPUT_TOKENS` | `2000000` | Site-wide input tokens generation may use per UTC day. |
| `SIE_DAILY_OUTPUT_TOKENS` | `200000` | Site-wide output tokens generation may use per UTC day. At either limit the page shows "Daily AI limit reached; showing source evidence" until 00:00 UTC. `/api/health` reports tokens and credits used and what is left. |
| `SIE_BASE_URL` | `https://api.superlinked.com` | Endpoint used for reranking and embedding. |
| `REPO_MASTER_EMBED_CHUNK_CAP` | `2000` | Most embedded symbols and chunks kept per revision of a repository. |
| `REPO_MASTER_EMBED_BATCH` | `16` | Texts sent to SIE in one embedding call (at most 128). |
| `REPO_MASTER_CHAT_DAILY_LIMIT` | `200` | Chat messages one visitor may send per day. |
| `REPO_MASTER_OVERVIEW_DAILY_LIMIT` | `40` | Overviews one visitor may generate per day. |

## API

- `GET /api/health` returns the server status, `github: { authenticated, remaining, resetAt }` (whether a token is configured, the API calls left in the current window and when it resets) and `sie: { creditsToday }`, the SIE credits charged on the current UTC day. The token itself is never returned.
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


## Known limits

- Symbol-level impact covers TypeScript and JavaScript. Other languages stay file-level.
- Indexing reads a bounded set of files near the change. Files left out, unresolved imports and dynamic imports are reported as coverage gaps.
- Analysis is static. Runtime wiring such as dynamic dispatch is not seen.
- Only public GitHub repositories can be imported.
- Imports share the GitHub API rate limit. When few calls are left, imports wait in the queue instead of failing, the page shows "Waiting for GitHub until HH:MM", and they resume automatically after the reset. Set `GITHUB_TOKEN` to raise the limit from 60 to 5,000 calls per hour.
- Reranking and semantic search need `SIE_API_KEY` and network access. Without them only the keyword ranking is available.

## Development and testing

```sh
npm run verify            # typecheck, tests and build
npm run examples:prepare  # fetch and index the reference merges
npm run check:clean-start # start from an empty data directory and check the server
```

The reference merges are pinned merges from public repositories used by the test suite and the clean-start check.

## License

MIT. See `LICENSE`.
