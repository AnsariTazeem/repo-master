# Repo Master

Large teams ship changes faster than developers can read every pull request and keep up with how the codebase works.
Repo Master helps developers see what shipped, how it fits into the system, and which other parts of the code it may affect.

## Workflow

Pick a repository, pick a merged pull request, and read what landed: the changed files, a grouped overview, and the code that depends on the change.

## Input

A merged pull request, identified by the commit before it and the commit where it landed. The demo uses three pinned merges from public repositories.

## Action

Repo Master reads the changed files from Git, indexes the TypeScript sources around them into a dependency graph, and walks the graph up to two hops from each changed symbol to find dependents. You can also ask questions about the code, and the evidence is ranked for you.

## Proof

Every dependent is shown with the path of imports and calls that leads to it, with file, line range and revision. Files in languages without symbol support stay file-level and say so.

## Setup

Requirements: Node.js at the version in `.nvmrc` and Git. Fixtures are fetched from GitHub, so network access is needed once.

```sh
nvm use                 # or install the Node version listed in .nvmrc
npm ci
npm run fixture:fetch   # fetches only the pinned commits of the demo repositories
npm run index -- RocketChat/Rocket.Chat 096b993ac674a676a7a6d169f45d5c157f1872db
npm run index -- RocketChat/Rocket.Chat 370295b5a1d4c81b56505c5c8136f6624eecb6f6
npm run index -- cli/cli 5f8ac9e06ca509c0f71babc294e1f9b243e800c5
npm run build
npm start               # http://127.0.0.1:3001
npm run verify          # typecheck, tests and build
```

`npm run demo:prepare` does the fetch and the three index steps in one command. It fetches only when a pinned commit is missing and skips merges that are already indexed, so running it again changes nothing.

`npm run check:clean-start` runs `demo:prepare` against a fresh temporary data directory, starts the server, and checks `/api/health` and one merge inventory.

Settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT`, `HOST` | `3001`, `127.0.0.1` | Server address |
| `REPO_MASTER_DATA` | `.cache/data/repo-master.db` | SQLite database |
| `REPO_MASTER_GIT_ROOT` | `.cache/git` | Local Git data |
| `REPO_MASTER_FETCH_BASE` | `https://github.com/` | Replacement remote prefix for the fixture fetch |

## Demo merges

| Merge | Landing | What it proves |
| --- | --- | --- |
| RocketChat/Rocket.Chat #40991 | squash | Symbol-level impact: changes to `useOpenRoom` and `RoomProvider` reach `RoomOpener` and `RoomOpenerEmbedded` in one hop and `RoomRoute` in two, each with an evidenced path. |
| RocketChat/Rocket.Chat #43647 | merge commit | The inventory and overview handle a merge-commit landing that touches app uploads, their definitions and tests. |
| cli/cli #15238 | merge commit | Honest limits: Go has no symbol traversal, so changes stay file-level and the report labels that. |

## Retrieval and reranking

`POST /api/retrieve` ranks evidence for a question. The ranker is `baseline`, `sie` or `auto`. The baseline is a keyword ranker that needs no key. Set `SIE_API_KEY` in the environment to rerank with the hosted SIE score route (`SIE_RERANK_MODEL` and `SIE_BASE_URL` override the model and endpoint). When the key is absent or the call fails, `auto` falls back to the baseline order and reports which ranker was used. The key is read from the environment only.

Run the retrieval evaluation, which reports recall@3 and median latency over fixed questions and candidate pools and writes the report to `.cache/`:

```sh
npm run eval:retrieval                      # baseline
npm run eval:retrieval -- --ranker sie      # requires SIE_API_KEY in the environment
```

## Known limits

- Symbol-level impact covers TypeScript and JavaScript. Other languages, such as Go and Markdown, stay file-level.
- Indexing reads a bounded set of files near the change. Files left out, unresolved imports and dynamic imports are reported as coverage gaps instead of being guessed.
- Dependents are found by static imports and calls up to two hops. Runtime wiring such as dynamic dispatch is not seen.
- The demo is pinned to three merges. Importing other repositories is available but is not part of the verified demo.
- The SIE reranker needs a key and network access. Without them only the baseline is available.
- Fixture fetching needs network access once. Everything after that runs from local Git data.

## License

MIT. See `LICENSE`.
