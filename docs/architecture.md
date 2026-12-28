# Architecture

Repo Master runs as one server process with one SQLite database in WAL mode. Background work runs in the same
process by default, or in a separate worker process that opens the same database.

## Processes

- **Server**: the HTTP API and the built client. It serves reads from local Git data, the graph snapshots and the
  caches below.
- **Workers**: import, index, embed and summary workers, all claiming rows of the `import_jobs` table by lease. They
  can run inside the server (`REPO_MASTER_WORKERS` above zero) or in `npm run worker` next to a server started with
  zero workers. No other service is needed.

## Data flow

import -> index -> summary -> cached views

1. **Import** fetches a repository's merged pull requests and records each merge's pinned `before` and `landed` revisions.
2. **Index** builds graph snapshots for both revisions of a merge and publishes them with the job's completion.
3. **Summary**: when a merge finishes indexing, and a visitor has the repository in their collection, the merge gets a
   summary job if it is among the repository's newest five. The job computes the merge view and writes the summary.
4. **Cached views**: `GET /api/repositories/:owner/:name/merges/:number/view` returns status, changed files,
   overview, impact and the summary state in one reply. The computed parts are stored by revision, so later opens read
   a row. The older per-part endpoints keep working and return the same content.

A summary that is still being written is reported as `pending` while every other part is complete. When the model or the
daily budget is unavailable the view carries a `fallback` summary with the reason, and the computed overview stands alone.

## Job priorities and budgets

- Order of claiming: import and index jobs first; embedding jobs run only when no index job is due; summary jobs run only
  when no import or index job is due.
- Summary jobs take the newest merge first. A repository starts at most `REPO_MASTER_SUMMARY_REPOSITORY_DAILY` summaries
  per UTC day (default 10).
- Generation draws on the existing daily token budget (`SIE_DAILY_INPUT_TOKENS`, `SIE_DAILY_OUTPUT_TOKENS`). When it is
  spent, the worker stops claiming and a refused job waits for the next UTC day. A first open then behaves as it did
  before: the summary is written on demand if budget remains, otherwise the computed overview is shown.
- Hovering or focusing a merged PR card for 300 ms requests its view. The server starts the summary if it is not
  cached, with the same deduplication, the same daily budget and the visitor's daily overview allowance. The client keeps
  one prefetch in flight at a time.

## Caching rules

- **Key**: `(repository, merge, before, landed, analysis version)` in the `merge_views` table. Merged revisions never
  change, so the only invalidation is a new analysis version.
- **Contents**: only complete, available parts are stored. A merge that is still being indexed, or a part that is
  unavailable, is recomputed on the next request.
- **Size**: each repository holds at most 16 MiB of cached views; the least recently used rows are dropped first. The
  cached bytes count toward the Git data limit that triggers least-recently-used repository eviction.
- **Deduplication**: concurrent requests for the same merge share one computation, and concurrent summary writes for the
  same revision share one model call.
- **HTTP**: a merge view carries a strong `ETag` and `Cache-Control: private, no-cache`. The server checks repository access
  before returning `304` for a matching `If-None-Match`. Direct responses above 1 KB support gzip, with a separate tag
  per representation. The response varies by accepted encoding and visitor cookie.
- **Client**: finished views are kept per repository and merge for the session, so reopening a merge makes no request.
  A view with a pending summary is requested again with a growing delay.

## Observability

The public `GET /api/health` endpoint is a small service-liveness probe returning `{"status":"ok"}`. An authorized HEAD
request returns only headers. It does not inspect visitors, upstream services or operational counters.

Detailed per-route request counts and p50/p95 response times over the latest 512 requests, merge-view cache statistics,
queue state and usage remain available to in-process operational diagnostics, not a public endpoint. Every API reply
still carries a `server-timing` header with its own handling time.

## Decision record

**Cache store: a SQLite table keyed by revision.**
- Serves: a second open under 50 ms that survives restarts and is shared by every process on the database.
- Alternatives: an in-memory cache is lost on restart and duplicated per process; Redis adds a service and memory.
- Cost on a 2 GB server: no extra memory; at most 16 MiB of disk per repository, counted in the disk budget.
- Fails safely: an unreadable or missing row is recomputed and replaced.

**Invalidation: by analysis version only.**
- Serves: correct data without refresh logic, since a merged revision never changes.
- Alternative: time-based expiry would recompute unchanged data and risk showing stale data after a version change.
- Cost: old-version rows are never read and age out through least-recently-used eviction.
- Fails safely: raising the version makes every view recompute on the next open.

**Background summaries: low-priority jobs in the existing queue.**
- Serves: a first open that finds the summary ready.
- Alternative: summarising every merge of every repository costs budget on merges nobody opens. Jobs are limited to the
  newest five merges of repositories in a visitor's collection and to the daily budget and per-repository cap.
- Cost: one job at a time; the model call dominates, no extra memory.
- Fails safely: with no budget or no model, nothing is generated early and the first open works as before.

**Hover prefetch: debounced, one request in flight per visitor.**
- Serves: starting the summary before the click.
- Alternative: prefetching on every pointer move would multiply requests and spend budget on merges nobody opens.
- Cost: at most one extra view request at a time; it counts against the same budget and allowance.
- Fails safely: prefetch errors are ignored, and a view is never required to have been prefetched.

**Failure: the computed overview with a pending or fallback marker.**
- Serves: changed files and impact never wait for the model.
- Alternative: failing the view when the summary fails would hide data that is ready.
- Cost: none beyond the held failure, which is remembered for 30 seconds to avoid repeated model calls.
- Fails safely: the reply is always complete except for the summary.

**No new services, no change to job leases or migration order.** The view cache is one appended migration, and summary
jobs reuse the lease, retry and fail handling of the existing job table.

## Scaling path

- More workers: raise `REPO_MASTER_WORKERS`, or run several worker processes against the same database. Leases keep each
  job with one worker.
- Larger caches: raise the per-repository view cap or move the database to faster disk before changing the design.
- A second server process can share the database, because caches and queues are in SQLite; per-process request
  deduplication then applies within each process, and the summary cache still prevents a second model call for a
  stored summary.
- Past the limits of one SQLite writer, the job and cache tables are the parts to move to a networked database; the
  access goes through the store module, so routes and workers do not change.
