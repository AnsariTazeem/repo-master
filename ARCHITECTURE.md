# Architecture

The server lives in `src/server`. Each directory is a domain module with one public entry, `index.ts`. Other modules import only that entry, and domain modules do not import each other in a cycle. `tests/module-boundaries.test.ts` enforces both rules.

## Modules

| Module | Responsibility |
| --- | --- |
| `config` | The one typed loader for every environment variable, with defaults and validation. Nothing else reads `process.env`. |
| `http` | Routes, input validation, security headers, rate limits and the error handler. Handlers parse input, call a service and let errors propagate. |
| `repositories` | Repository and merge records, the GitHub client, landing-commit resolution and repository URL parsing. |
| `merges` | Merge lookup, availability, paging, inventory, file patches and fetching of the blobs a merge needs. |
| `git` | Read-only Git access: running commands, trees, source ranges, fetching and disk usage. |
| `indexing` | Language extractors and the code graph built from one revision, plus the graph store interface. |
| `analysis` | Impact traversal and the overview report built from a merge and its graph. |
| `retrieval` | The evidence pool and the rankers, a local baseline and an optional hosted reranker. |
| `chat` | Grounded answers and the per-answer log. |
| `jobs` | The import and index queues, their workers and the import service. |
| `store` | The SQLite schema and the repositories that persist records and graphs. |

`errors.ts` holds the shared error type. A service throws an `AppError` with a code such as `not-found` or `invalid`, and the http module maps each code to a status in one table.

## Data flow

1. A client submits a repository URL. The import service validates it and queues an import job.
2. The importer fetches merge metadata and the Git data it needs, then queues an index job for each merge.
3. The index worker builds a graph for the revisions and saves it in the store.
4. Overview, impact, retrieval and chat requests read the stored graph and the local Git data. Retrieval ranks evidence from the pool, and chat answers from that evidence.

## Scaling path

- **Separate worker process.** `worker.ts` already runs the index worker without the HTTP server; start the server with `REPO_MASTER_WORKERS=0` and run the worker as its own process, or several, against the same database. Moving the importer out the same way is the next step.
- **Storage seam.** Services depend on the `CatalogSource` and `GraphStore` interfaces, not on SQLite. A different database replaces `store` without changes to other modules.
- **Configuration.** One config object is passed in at startup, so each process can be tuned by its environment alone.
