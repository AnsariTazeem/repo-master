# Repo Master

Repo Master is for developers who need to catch up on a fast-moving codebase. It imports a public GitHub repository, lets you pick a merged pull request, and shows what changed and which code may be affected. You can then ask questions about the code and get answers that cite files and lines.

## What you can do

- Add any public GitHub repository by URL, with an optional branch.
- Browse its files and its package map in 2D and 3D.
- Pick a merged pull request from the repository history, or paste its GitHub link to open that PR directly in **Impact**.
- Read **Changed files**, the files the merge touched.
- Read **Overview**, a computed summary of the merge and a written summary.
- In **Impact**, select **Show evidence** on a dependency to inspect its chain of imports or calls and the source lines recorded for that revision. This shows a code relationship, not a runtime failure.
- Read **Diff**, the patch for each changed file.
- Ask questions in chat. Answers cite files and lines.

Copy the address bar to share a repository, a PR tab, or the selected file. For example, `/r/owner/repo/pull/42` opens Overview, and `/r/owner/repo/pull/42/impact` opens Impact. A reader who hasn’t opened that public repository confirms before it is added to their own workspace. Older query-string links still work.

## What it analyzes

Symbols and dependencies are read for TypeScript, JavaScript, Python, Go, Java and Rust. Files in other languages are listed at file level: Repo Master shows that they changed and which files reference them, but not their symbols.

| File kind | What Repo Master reports |
| --- | --- |
| TypeScript, JavaScript, Python, Go, Java, Rust | Changed symbols, and the imports and calls that lead to each dependent. |
| Other languages | The file and its references, at file level. |
| Stylesheets (CSS, Sass, Less) | The files that import or link the stylesheet, and the selectors that changed. |
| Pages and templates (HTML, Vue, Svelte) | The files that link the page, and the scripts, stylesheets and assets it loads. |
| Data files (JSON, YAML, TOML) | The top-level keys that changed, and the code that reads the file. |
| Manifests and lockfiles | Dependency changes, with the lockfiles changed beside them. |
| Build, test and CI configuration, container files | What the change configures, taken from the diff. |
| Documentation | The documentation files that changed. |
| Assets (images, fonts, media, archives) | The asset that changed and the files that reference it. |
| Generated files | The generated file, labelled as generated. |

Analysis is static. Repository code is never run, so runtime wiring such as dynamic dispatch is not seen. Files left out by the limits, unresolved imports and dynamic imports are reported as coverage gaps.

## How it works

1. **Import.** The API reads the repository's merged pull requests from GitHub and records, for each merge, the commit before it and the commit where it landed. It handles merge commits, squash merges and rebase merges.
2. **Fetch.** A worker fetches only the commits each merge needs, as Git commits and trees. File contents of a merge are fetched when it is first opened, within the limits below.
3. **Index.** A worker parses the changed files and the files near them, and stores symbols, imports and calls for both revisions of the merge in SQLite.
4. **Impact.** The impact step walks the dependency graph from each changed symbol up to a fixed depth. Each dependent keeps the path that reaches it.
5. **Cached views.** The overview, impact and summary of a merge are stored by revision, so later opens read a stored row.

Chat ranks evidence for a question with exact matches, keyword matches and graph neighbours. With a SIE key it also searches by embeddings and reranks the result. Chat masks recognized email addresses, phone numbers and common token formats locally before sending text to the hosted service. Other text and relevant source excerpts can still be sent; do not submit confidential information. The visitor’s action log records the steps and citations, not the question text.

See [docs/architecture.md](docs/architecture.md) for processes, job priorities and budgets.

## Quick start

Requirements: Node.js at the version in `.nvmrc`, and Git.

```sh
npm ci
npm run build
npm start
```

Open http://127.0.0.1:3001 and enter a public GitHub repository URL to explore its map and history. If you already have a merged PR link, paste it into the same field.

Check the checkout with `npm run verify`. It runs the type check, all tests and the build.

Two optional environment variables enable more:

- `GITHUB_TOKEN` raises the GitHub API limit from 60 to 5,000 calls per hour. The server logs at startup whether a token is set, never its value.
- `SIE_API_KEY` enables the AI features: written merge summaries, chat answers, reranking and semantic search. Without it, the computed overview and keyword ranking are used.

## Configuration

Every variable is optional. Invalid numbers fall back to the default, except `PORT`, which stops the server with an error.

### Server

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address the server listens on. |
| `PORT` | `3001` | Port the server listens on, 0 to 65535. |
| `REPO_MASTER_DATA` | `.cache/data/repo-master.db` | Path of the SQLite database. |
| `REPO_MASTER_GIT_ROOT` | `.cache/git` | Directory for local Git data. |
| `REPO_MASTER_WORKERS` | `2` | Jobs the API process runs at once, at most 8. Use `0` when `npm run worker` runs separately. |
| `ORIGIN_SECRET` | unset | When set, API requests must carry this value in the `x-origin-secret` header. |
| `REPO_MASTER_TRUST_PROXY` | unset | `true` or `1` reads the client address from `x-forwarded-for`. Any other header name reads that header. |

### Git locale

Registered local repositories inherit the Git process locale. A search optimization is used only when every locale value below is unset, empty, or a C-family locale (C, POSIX, or C.UTF-8). Other locales use the ordinary search. Verified public repositories run Git with a fixed C locale; no host setting is needed for them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LC_ALL` | unset | Locale override for all categories. |
| `LC_CTYPE` | unset | Character classification and encoding. |
| `LC_COLLATE` | unset | String collation order. |
| `LANG` | unset | Default locale when no category overrides it. |

### Imports and limits

| Variable | Default | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | unset | GitHub API token used for imports. |
| `REPO_MASTER_FETCH_BASE` | unset | Legacy remote prefix. Fixture acquisition uses its own explicit local mirror setting. |
| `REPO_MASTER_FETCH_BYTES` | `67108864` | Most bytes of file contents fetched for one merge (64 MiB). |
| `REPO_MASTER_FETCH_FILES` | `4000` | Most files fetched for one merge. |
| `REPO_MASTER_MAX_GIT_BYTES` | `21474836480` | Most local Git data in bytes (20 GiB). Least recently used repositories are removed to stay under it. |
| `REPO_MASTER_MAX_REPOS` | `50` | Most repositories kept on the server. |
| `REPO_MASTER_ALLOWED_OWNERS` | unset | Comma-separated GitHub owners. When set, only their repositories can be imported. |
| `REPO_MASTER_COLLECTION_LIMIT` | `20` | Most repositories one visitor can keep in a collection. |
| `REPO_MASTER_IMPORT_LIMIT` | `20` | Imports one visitor may start per hour. |
| `REPO_MASTER_IMPORT_CONCURRENCY` | `2` | Repository imports that run at once, at most 8. |
| `REPO_MASTER_MERGE_CONCURRENCY` | `4` | Merges imported at once within one repository, at most 16. |
| `REPO_MASTER_VISITOR_IMPORTS` | `1` | Imports one visitor may have running at once. Waiting imports are served round-robin across visitors. |
| `REPO_MASTER_VISITOR_INDEX_JOBS` | `1` | Indexing jobs one visitor's imports may have running at once. |
| `REPO_MASTER_IMPORT_TIME_MS` | `900000` | Time limit for one repository import (15 minutes). Merges left over stay queued. |
| `REPO_MASTER_MERGE_TIME_MS` | `120000` | Time limit for importing one merge (2 minutes). |
| `REPO_MASTER_TREE_FILES` | `1000000` | Most files read from one revision's tree for the package map. Larger trees are marked partial. |
| `REPO_MASTER_TREE_TIME_MS` | `60000` | Longest time spent listing one revision's tree (1 minute). |
| `REPO_MASTER_MAP_NODES` | `200` | Most packages shown in the package map, at least 2. Smaller packages are grouped into one block. |

### Analysis

| Variable | Default | Meaning |
| --- | --- | --- |
| `REPO_MASTER_INDEX_BYTES` | unset | Most source bytes read to look for code that depends on a merge's changes. Unset sizes it from the server's memory, between 16 and 64 MiB. |
| `REPO_MASTER_INDEX_CANDIDATES` | `3000` | Most files read for that search. Changed files are always read and never count against it. |
| `REPO_MASTER_SOURCE_FETCH_BYTES` | `268435456` | Most source bytes fetched for one revision so its files can be searched for code that depends on a merge (256 MiB). Files a revision shares with an earlier one are fetched once. |

### AI features

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIE_API_KEY` | unset | Key for the Superlinked SIE service. Enables the AI features. |
| `SIE_BASE_URL` | `https://api.superlinked.com` | Endpoint for SIE requests. |
| `SIE_RERANK_MODEL` | `Qwen/Qwen3-Reranker-0.6B` | Model that reranks evidence. |
| `SIE_EMBED_MODEL` | `BAAI/bge-m3` | Model that embeds code and questions. |
| `SIE_OVERVIEW_MODEL` | `Qwen/Qwen3.8-27B-FP8` | Model that writes merge summaries. |
| `SIE_CHAT_MODEL` | `Qwen/Qwen3.8-27B-FP8` | Model that writes chat answers. |
| `SIE_ROUTER_MODEL` | `knowledgator/gliclass-instruct-large-v1.0` | Model that classifies chat questions. |
| `SIE_GUARD_MODEL` | `fastino/gliguard-LLMGuardrails-300M` | Model that checks chat messages for unsafe requests. |
| `SIE_REDACT_MODEL` | `superlinked/pii-redact` | Model that removes personal data from chat text. |
| `SIE_CHAT_MAX_TOKENS` | `700` | Most tokens in one chat answer. |
| `SIE_OVERVIEW_MAX_TOKENS` | `900` | Most tokens in one written summary. |
| `SIE_DAILY_INPUT_TOKENS` | `2000000` | Input tokens generation may use per UTC day, for all visitors. |
| `SIE_DAILY_OUTPUT_TOKENS` | `200000` | Output tokens generation may use per UTC day, for all visitors. |
| `REPO_MASTER_EMBED_CHUNK_CAP` | `300` | Most embedded symbols and code chunks kept per merge. |
| `REPO_MASTER_EMBED_DAILY_TOKENS` | `200000` | Input tokens all visitors together may embed per UTC day. |
| `REPO_MASTER_EMBED_BATCH` | `16` | Texts sent in one embedding call, at most 128. |
| `REPO_MASTER_CHAT_LIMIT` | `30` | Chat messages one visitor may send per minute. |
| `REPO_MASTER_CHAT_DAILY_LIMIT` | `200` | Chat messages one visitor may send per day. |
| `REPO_MASTER_OVERVIEW_DAILY_LIMIT` | `40` | Written summaries one visitor may request per day. |
| `REPO_MASTER_SUMMARY_REPOSITORY_DAILY` | `10` | Summaries written ahead of any visitor, per repository per UTC day. |

## Limits

- Only public GitHub repositories can be imported.
- GitHub must confirm a repository is public before it can be added to a collection. If GitHub is unavailable or its rate limit is reached, try adding it again later. Imports already in the queue wait for the rate limit to reset and then resume.
- Generation shares a daily budget of 2,000,000 input and 200,000 output tokens per UTC day. At either limit the page shows "Daily AI limit reached; showing source evidence" until 00:00 UTC. Computed overviews and cited evidence stay available.
- Embedding has its own budget of 200,000 input tokens per UTC day. When it is used up, search uses keyword ranking until the next UTC day.
- For one merge, at most 4,000 files and 64 MiB of file contents are fetched. Files left out are listed in the merge's coverage.
- A repository import stops after 15 minutes and a single merge after 2 minutes. Merges left over stay queued, and the import continues the next time the repository is opened.
- The package map reads up to 1,000,000 files in 60 seconds from one revision's tree. Larger or slower trees are marked partial. The map shows at most 200 packages and groups the rest into one block.
- Local Git data is capped at 20 GiB and 50 repositories.

## Development

```sh
npm run dev          # client with hot reload
npm run dev:api      # API with restart on change
npm run typecheck    # type check
npm test             # all tests
npm run build        # client and server build
npm run verify       # type check, tests and build
npm run worker       # separate worker process, with REPO_MASTER_WORKERS=0 on the server
npm run index -- <owner/name> <commit-sha>
npm run eval:retrieval # local lexical baseline; no hosted calls
npm run inspect:merge
npm run fixture:fetch
npm run check:clean-start
```

Retrieval evaluation runs the lexical baseline by default, even when a provider key is configured. Both pinned trees for every selected labeled merge must be resident in the dedicated fixture cache (populate with `npm run fixture:fetch`); evaluation never fetches or mutates the Git fixture. An incomplete fixture fails before scoring or writing a report. Evaluation uses a trusted private fixture cache; do not change the cache while an evaluation is running. The pinned object-presence check is not a full Git integrity scan. Explicit `npm run eval:retrieval -- --ranker sie` or `--ranker hybrid` requires `SIE_API_KEY` and may consume provider credits. Each invocation measures only the selected mode; hosted runs compare compatible saved reports without running the other modes again.

Tests live in `tests/` and run with the Node test runner: `node --test tests/<file>.test.ts`. Helpers are in `tests/support/`. Fixture repositories exist only under `tests/`. On Linux or WSL, `npm run fixture:fetch` downloads the pinned public fixtures to `.cache/fixtures/git`. Set `REPO_MASTER_FIXTURE_GIT_ROOT` for a different dedicated directory; it must not overlap application Git or database storage. For an offline fetch, `REPO_MASTER_FIXTURE_FETCH_BASE` accepts an absolute path to trusted, plain bare mirrors arranged as `owner/name.git`. Unrecognized or outdated fixture directories are left untouched: point the command and tests at a fresh fixture root. Browser tests use Playwright with headless Chromium.

## License

MIT. See `LICENSE`.
