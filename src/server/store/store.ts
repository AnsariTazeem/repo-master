import { assertStorageCapacity, storageMetadataBytes, storageMetadataInodes, StorageCapacityError } from '../capacity/index.ts';
import { createStorageCapacityLedger, storageCapacityMigration, type StorageReservationRecord, type StorageCapacityOutstanding } from './storage-capacity.ts';
import { branchWorkspaceCoreMigration } from './branch-workspace-schema.ts';
import { branchWorkspaceClosureMigration } from './branch-workspace-generation-closure-schema.ts';
import { archiveFoldedRepository, orphanDerivedTables } from './orphan-derived-keys.ts';
import { createRepositoryLifecycle, repositoryLifecycleMigration, type AccessIdentity, type AccessMemberIdentity, type SavedRepositoryAddress, type VisibilityReservation } from './repository-lifecycle.ts';
import { createCollectionSummaryReader } from './collection-summaries.ts';
import { createSelectedMergeReader } from './selected-merge.ts';
import { createMemberHistoryPageReader } from './member-history-page.ts';
import { createMemberRevisionReader } from './member-revision.ts';
import { createImportAdmissionReader, type ImportAdmissionReader } from './import-admission.ts';
import { scopeGraphStore, scopeEmbeddingStore, scopeSummaryStore, scopeViewCache, scopeSieCache } from './scoped-data.ts';
import { assertRepositoryFence, currentRepositoryFence } from '../access/index.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../errors.ts';
import { defaultDatabasePath } from '../config/index.ts';
import { type GraphStore, type PublishInput, blobParseMigration, createGraphStore, graphMigration, indexerVersion } from '../indexing/index.ts';
import { type EmbeddingStore, createEmbeddingStore, embeddingMigration } from '../embeddings/index.ts';
import { type SieBudget, type SieCache, type SieUsageStore, createSieBudget, createSieCache, createSieUsageStore, sieBudgetMigration, sieTokenMigration, sieUsageMigration } from '../sie/index.ts';
import { type SummaryStore, createSummaryStore, summaryMigration } from '../summary/index.ts';
import { type ViewCache, createViewCache, viewCacheMigration } from '../views/index.ts';
import type { VisitorCollections } from '../visitors/index.ts';
import { isLiteralBranch } from '../repositories/index.ts';
import type { CatalogSource, ImportStatus, IndexStatus, MergeBasis, MergeIndex, MergeRecord, RepositoryRecord } from '../repositories/index.ts';
import type { RepositorySummaryRecord, RepositorySummaryScope, RepositoryMemberScope, RepositoryMergeSelection, RepositoryHistoryPage, RepositoryRevisionSelection, PageQuery } from '../repositories/index.ts';

export { defaultDatabasePath };

// The previous startup seeded these records with active status. An import sets the tracked branch and records a job.
const legacySeedRepositories = `FROM repositories
  WHERE status = 'active' AND branch IS NULL
  AND NOT EXISTS (SELECT 1 FROM import_jobs WHERE repository_id = repositories.id AND kind = 'import')`;

// Entries are append-only: never insert, reorder or edit a shipped entry. Databases record how many have run.
export const migrations = [
  `CREATE TABLE repositories (
     id INTEGER PRIMARY KEY,
     owner TEXT NOT NULL,
     name TEXT NOT NULL,
     default_branch TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     UNIQUE (owner, name)
   );
   CREATE TABLE merges (
     id INTEGER PRIMARY KEY,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     number INTEGER NOT NULL,
     url TEXT NOT NULL,
     before TEXT NOT NULL,
     landed TEXT NOT NULL,
     basis TEXT NOT NULL CHECK (basis IN ('merge-commit', 'squash', 'rebase', 'submitted-patch')),
     merged_at TEXT,
     UNIQUE (repository_id, number)
   );`,
  `ALTER TABLE repositories ADD COLUMN branch TEXT;
   ALTER TABLE repositories ADD COLUMN failure_reason TEXT;
   CREATE TABLE merges_next (
     id INTEGER PRIMARY KEY,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     number INTEGER NOT NULL,
     url TEXT NOT NULL,
     before TEXT NOT NULL,
     landed TEXT NOT NULL,
     basis TEXT CHECK (basis IN ('merge-commit', 'squash', 'rebase', 'submitted-patch')),
     merged_at TEXT,
     status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('queued', 'importing', 'ready', 'partial', 'failed')),
     reason TEXT,
     label TEXT,
     UNIQUE (repository_id, number)
   );
   INSERT INTO merges_next (id, repository_id, number, url, before, landed, basis, merged_at)
     SELECT id, repository_id, number, url, before, landed, basis, merged_at FROM merges;
   DROP TABLE merges;
   ALTER TABLE merges_next RENAME TO merges;
   CREATE TABLE import_jobs (
     id INTEGER PRIMARY KEY,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     branch TEXT NOT NULL,
     merge_limit INTEGER NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
     attempts INTEGER NOT NULL DEFAULT 0,
     max_attempts INTEGER NOT NULL,
     run_after INTEGER NOT NULL,
     lease_expires_at INTEGER,
     attempt_token TEXT,
     failure_reason TEXT
   );
   CREATE INDEX import_jobs_due ON import_jobs (status, run_after);`,
  graphMigration,
  `ALTER TABLE merges ADD COLUMN title TEXT;
   ALTER TABLE merges ADD COLUMN author TEXT;
   ALTER TABLE import_jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'refresh';
   CREATE TABLE import_cursors (
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     branch TEXT NOT NULL,
     oldest_merged_at TEXT,
     oldest_number INTEGER,
     newest_merged_at TEXT,
     newest_number INTEGER,
     exhausted INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (repository_id, branch)
   );`,
  `ALTER TABLE import_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'import';
   ALTER TABLE import_jobs ADD COLUMN merge_number INTEGER;
   ALTER TABLE import_jobs ADD COLUMN outcome TEXT;
   ALTER TABLE import_jobs ADD COLUMN progress_done INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE import_jobs ADD COLUMN progress_total INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX import_jobs_merge ON import_jobs (repository_id, kind, merge_number);`,
  `ALTER TABLE repositories ADD COLUMN last_used_at INTEGER;`,
  `CREATE TABLE visitors (
     id TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE collection_entries (
     visitor_id TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     added_at INTEGER NOT NULL,
     PRIMARY KEY (visitor_id, repository_id)
   );
   CREATE INDEX collection_entries_repository ON collection_entries (repository_id);`,
  `ALTER TABLE visitors ADD COLUMN active_at INTEGER;`,
  sieUsageMigration,
  embeddingMigration,
  `DELETE FROM graph_snapshots WHERE repository IN (SELECT owner || '/' || name ${legacySeedRepositories});
   DELETE FROM embedding_units WHERE repository IN (SELECT owner || '/' || name ${legacySeedRepositories});
   DELETE FROM embedding_progress WHERE repository IN (SELECT owner || '/' || name ${legacySeedRepositories});
   DELETE FROM repositories WHERE id IN (SELECT id ${legacySeedRepositories});`,
  `ALTER TABLE import_jobs ADD COLUMN visitor_id TEXT;
   ALTER TABLE import_jobs ADD COLUMN claimed_at INTEGER;`,
  `ALTER TABLE repositories ADD COLUMN git_bytes INTEGER;
   ALTER TABLE repositories ADD COLUMN head_revision TEXT;`,
  `ALTER TABLE import_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE embed_usage (
     day TEXT PRIMARY KEY,
     tokens INTEGER NOT NULL DEFAULT 0
   ) WITHOUT ROWID;`,
  sieTokenMigration,
  summaryMigration,
  viewCacheMigration,
  sieBudgetMigration,
  blobParseMigration,
  `ALTER TABLE graph_snapshots ADD COLUMN scope TEXT;`,
  `ALTER TABLE import_jobs ADD COLUMN index_version TEXT;`,
  // Direct links can add a PR outside the imported branch history window.
  `ALTER TABLE merges ADD COLUMN history_listed INTEGER NOT NULL DEFAULT 1;`,
  `ALTER TABLE repositories ADD COLUMN upstream_id INTEGER CHECK(upstream_id IS NULL OR (typeof(upstream_id)='integer' AND upstream_id BETWEEN 1 AND 9007199254740991));
   ALTER TABLE repositories ADD COLUMN artifact_key TEXT;
   ALTER TABLE repositories ADD COLUMN identity_blocked INTEGER NOT NULL DEFAULT 0 CHECK(identity_blocked IN (0,1));
   CREATE UNIQUE INDEX repositories_artifact_key ON repositories(artifact_key) WHERE artifact_key IS NOT NULL;
   CREATE INDEX repositories_identity_address ON repositories(owner COLLATE NOCASE,name COLLATE NOCASE);
   CREATE UNIQUE INDEX repositories_bound_address ON repositories(owner COLLATE NOCASE,name COLLATE NOCASE) WHERE artifact_key IS NOT NULL;
   CREATE TRIGGER repository_identity_immutable BEFORE UPDATE OF upstream_id,artifact_key,identity_blocked ON repositories
     WHEN NEW.upstream_id IS NOT OLD.upstream_id OR NEW.artifact_key IS NOT OLD.artifact_key OR NEW.identity_blocked<OLD.identity_blocked
     BEGIN SELECT RAISE(ABORT,'Repository identity is immutable'); END;
   CREATE TRIGGER repository_binding_pair BEFORE INSERT ON repositories
     WHEN (NEW.artifact_key IS NULL)<>(NEW.upstream_id IS NULL) OR (NEW.artifact_key IS NULL AND NEW.identity_blocked<>0)
     BEGIN SELECT RAISE(ABORT,'Invalid repository identity'); END;
   CREATE TRIGGER repository_identity_block AFTER UPDATE OF identity_blocked ON repositories
     WHEN NEW.identity_blocked=1 AND OLD.identity_blocked=0 BEGIN
       UPDATE import_jobs SET status='failed',attempt_token=NULL,lease_expires_at=NULL,failure_reason='Repository access changed.'
         WHERE repository_id=NEW.id AND status IN ('queued','running');
     END;
   CREATE TRIGGER repository_blocked_job BEFORE INSERT ON import_jobs
     WHEN EXISTS(SELECT 1 FROM repositories WHERE id=NEW.repository_id AND identity_blocked=1)
     BEGIN SELECT RAISE(ABORT,'Repository access changed'); END;
   CREATE TRIGGER repository_blocked_requeue BEFORE UPDATE OF status ON import_jobs
     WHEN NEW.status IN ('queued','running') AND EXISTS(SELECT 1 FROM repositories WHERE id=NEW.repository_id AND identity_blocked=1)
     BEGIN SELECT RAISE(ABORT,'Repository access changed'); END;`,
  repositoryLifecycleMigration,
  storageCapacityMigration,
  branchWorkspaceCoreMigration,
  branchWorkspaceClosureMigration,
];

export const defaultMergeLimit = 30;
export const defaultMaxAttempts = 3;

/** `refresh` pulls merges newer than those known; `older` fetches the next page of older merges. */
export type ImportMode = 'refresh' | 'older';

/** Position of the imported window of merged pull requests for one repository branch. */
export interface ImportCursor {
  oldest?: { mergedAt: string; number: number };
  newest?: { mergedAt: string; number: number };
  /** True once no older merged pull request is left to import. */
  exhausted: boolean;
}

export interface ImportRequest {
  /** Anonymous, validated immutable upstream identity, only bound on first insert. */
  upstreamId?: number;
  /** Exact legacy row observed at admission. Does not grant or create a new binding. */
  expectedLegacyId?: number;
  expectedRepositoryId?: number;
  expectedArtifactKey?: string;
  /** Original bound grant check; synchronous, never refresh proof inside a writer lock. */
  assertAdmission?: () => void;
  /** Exact original member, separate from queue fairness attribution. */
  admissionMember?: {visitorId:string;membershipEpoch?:number};
  owner: string;
  name: string;
  defaultBranch: string;
  /** Branch to track; defaults to the default branch. */
  branch?: string;
  limit?: number;
  maxAttempts?: number;
  mode?: ImportMode;
  /** A single verified GitHub merge, independent of the normal history cursor. */
  target?: MergeRecord;
  /** Visitor who asked for the import; jobs are shared fairly between visitors. */
  visitorId?: string;
  /** Earliest time the job may start; defaults to the enqueue time. */
  runAfter?: number;
  /** Shown with the queued repository, for example while waiting for the GitHub API budget. */
  reason?: string;
}

/** Limits for concurrent claims. */
export interface ClaimOptions {
  /** Most background jobs of this kind one visitor may have running at once; 0 or unset means no limit. */
  perVisitor?: number;
  /** Most index jobs from one repository that may run at once; 0 or unset means no limit. */
  perRepository?: number;
}

interface QueuedRow {
  id: number;
  visitor: string;
  runAfter: number;
  /** Jobs of one group take turns with other groups; defaults to the visitor. */
  group?: string;
}

/**
 * Orders waiting jobs round-robin across groups (visitors unless a row names another group): the group served
 * longest ago goes first, and each group's own jobs keep their order. A job whose visitor is at its running limit is
 * passed over; jobs nobody asked for have no limit.
 */
export function fairOrder(
  rows: readonly QueuedRow[],
  lastServed: ReadonlyMap<string, number>,
  running: ReadonlyMap<string, number>,
  perVisitor = 0,
): number[] {
  const groups = new Map<string, QueuedRow[]>();
  for (const row of [...rows].sort((a, b) => a.runAfter - b.runAfter || a.id - b.id)) {
    const key = row.group ?? row.visitor;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(row);
  }
  const served = new Map(lastServed);
  const busy = new Map(running);
  const order: number[] = [];
  let tick = Math.max(0, ...served.values()) + 1;
  const eligible = (row: QueuedRow) => !(perVisitor > 0 && row.visitor !== '' && (busy.get(row.visitor) ?? 0) >= perVisitor);
  for (;;) {
    let pick: string | undefined;
    let pickRow: QueuedRow | undefined;
    for (const [group, queue] of groups) {
      const head = queue.find(eligible);
      if (!head) continue;
      const rank = served.get(group) ?? -1;
      const best = pick === undefined ? undefined : (served.get(pick) ?? -1);
      if (pickRow === undefined || rank < best! || (rank === best && (head.runAfter - pickRow.runAfter || head.id - pickRow.id) < 0)) {
        pick = group;
        pickRow = head;
      }
    }
    if (pick === undefined || pickRow === undefined) return order;
    groups.get(pick)!.splice(groups.get(pick)!.indexOf(pickRow), 1);
    order.push(pickRow.id);
    served.set(pick, tick++);
    busy.set(pickRow.visitor, (busy.get(pickRow.visitor) ?? 0) + 1);
  }
}

/** A claimed job. Every later write must present its attempt token. */
export interface ImportJob {
  readonly kind: 'import';
  readonly claimedAt: number;
  readonly trackedBranch: string | null;
  id: number;
  repositoryId: number;
  artifactKey?: string;
  upstreamId?: number;
  owner: string;
  name: string;
  branch: string;
  limit: number;
  mode: ImportMode;
  targetNumber?: number;
  attempt: number;
  maxAttempts: number;
  token: string;
}

/** A claimed embedding job for one merge's landed revision. Every later write must present its attempt token. */
export interface EmbedJob {
  readonly kind: 'embed';
  readonly claimedAt: number;
  readonly trackedBranch: string | null;
  id: number;
  repositoryId: number;
  artifactKey?: string;
  upstreamId?: number;
  owner: string;
  name: string;
  number: number;
  landed: string;
  attempt: number;
  maxAttempts: number;
  token: string;
}

/** Waiting and running counts of one job kind. A job whose lease expired counts as due, not running. */
export interface QueueCounts {
  /** Jobs waiting to run, due or not. */
  queued: number;
  /** Waiting jobs whose start time has come. */
  due: number;
  running: number;
  oldestWaitMs: number;
}

/** A claimed indexing job for one merge. Every later write must present its attempt token. */
export interface IndexJob {
  readonly kind: 'index';
  readonly claimedAt: number;
  readonly trackedBranch: string | null;
  id: number;
  repositoryId: number;
  artifactKey?: string;
  upstreamId?: number;
  owner: string;
  name: string;
  number: number;
  before: string;
  landed: string;
  attempt: number;
  maxAttempts: number;
  token: string;
}

/** A claimed job that writes the overview summary of one merge. Every later write must present its attempt token. */
export interface SummaryJob {
  readonly kind: 'summary';
  readonly claimedAt: number;
  readonly trackedBranch: string | null;
  id: number;
  repositoryId: number;
  artifactKey?: string;
  upstreamId?: number;
  owner: string;
  name: string;
  number: number;
  attempt: number;
  maxAttempts: number;
  token: string;
}

/** A claimed job that precomputes and caches the merge view. Every later write must present its attempt token. */
export interface ViewJob {
  readonly kind: 'view';
  readonly claimedAt: number;
  readonly trackedBranch: string | null;
  id: number;
  repositoryId: number;
  artifactKey?: string;
  upstreamId?: number;
  owner: string;
  name: string;
  number: number;
  before: string;
  landed: string;
  attempt: number;
  maxAttempts: number;
  token: string;
}

export type JobLease = ImportJob | IndexJob | EmbedJob | SummaryJob | ViewJob;
type JobClock = number | (() => number);
const positiveJobId = (value:unknown):value is number => typeof value==='number' && Number.isSafeInteger(value) && value>0;
const jobTime = (value:unknown):value is number => typeof value==='number' && Number.isSafeInteger(value)&&value>=0;
const validLeaseTime = (now:number,leaseMs:number) => jobTime(now)&&positiveJobId(leaseMs)&&Number.isSafeInteger(now+leaseMs);

export const defaultIndexAttempts = 3;
/** Merges of a new repository indexed up front, newest first; later ones wait until opened or until the queue is idle. */
export const upfrontIndexCount = 5;
const idlePriority = -1;
const defaultEmbedAttempts = 2;
const defaultSummaryAttempts = 2;
/** Newest merges of a repository that get a summary before anyone opens them. */
export const summaryMergeCount = 5;
const indexStalled = 'Indexing stopped responding too many times.';
/** Most precomputed view jobs queued per repository at a time. */
export const viewJobsPerRepository = 30;
const defaultViewAttempts = 2;

export interface JobState {
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  failureReason?: string;
}

export interface Store extends CatalogSource, VisitorCollections, ImportAdmissionReader {
  repositorySummaries(scope: RepositorySummaryScope): RepositorySummaryRecord[];
  memberMerge(scope:RepositoryMemberScope,number:number):RepositoryMergeSelection|undefined;
  memberHistoryPage(scope:RepositoryMemberScope,query:PageQuery):RepositoryHistoryPage|undefined;
  memberRevision(scope:RepositoryMemberScope,revision?:string):RepositoryRevisionSelection|undefined;
  /** Number of stored visitors. */
  visitorCount(): number;
  /** Revision-pinned source graph snapshots. */
  graph: GraphStore;
  /** Per-day record of calls to the hosted models. */
  sieUsage: SieUsageStore;
  sieBudget: SieBudget;
  sieCache: SieCache;
  /** Vectors of embedded code, kept by content hash. */
  embeddings: EmbeddingStore;
  summaries: SummaryStore;
  /** Computed merge views by revision, counted in the disk budget. */
  viewCache: ViewCache;
  close(): void;
  legacyImportId(owner:string,name:string):number|undefined;
  importIdentity(owner:string,name:string):{repositoryId:number;upstreamId:number;artifactKey:string;blocked:boolean}|undefined;
  blockImportIdentity(repositoryId:number,artifactKey:string):void;
  accessIdentity(owner:string,name:string):AccessIdentity|undefined;
  wasRetired(owner:string,name:string):boolean;
  memberIdentity(visitorId:string,owner:string,name:string):AccessMemberIdentity|undefined;
  savedAddresses(visitorId:string):SavedRepositoryAddress[];
  addBound(visitorId:string,binding:AccessIdentity):boolean;
  addBoundReceipt(visitorId:string,binding:AccessIdentity,admission?:{branch:string;assertCurrent:()=>void;membershipEpoch?:number}):AccessMemberIdentity|undefined;
  /** Literal tracked branch of the exact captured active artifact, not a catalogue read. */
  importBranchForBinding(binding:Pick<AccessIdentity,'repositoryId'|'upstreamId'|'artifactKey'|'owner'|'name'>):string|undefined;
  importBranchMatches(binding:Pick<AccessIdentity,'repositoryId'|'upstreamId'|'artifactKey'|'owner'|'name'>,branch:string):boolean;
  importMemberBranchMatches(visitorId:string,binding:Pick<AccessIdentity,'repositoryId'|'upstreamId'|'artifactKey'|'owner'|'name'>,branch:string,membershipEpoch?:number):boolean;
  retireIdentity(repositoryId:number,artifactKey:string):boolean;
  reserveVisibilityCheck(nowMs:number,maxChecksPerHour:number):VisibilityReservation;
  pauseVisibilityChecks(untilMs:number):void;
  getStorageCapacity(device:string,excludeId?:string):StorageCapacityOutstanding;
  reserveStorageCapacity(record:StorageReservationRecord,validate:(outstanding:StorageCapacityOutstanding)=>void):void;
  storageReservationExists(record:Pick<StorageReservationRecord,'id'|'hostId'|'bootId'|'device'>):boolean;
  releaseStorageCapacity(id:string,hostId:string,bootId:string):boolean;
  cleanupPreviousStorageBoot(hostId:string,bootId:string):number;
  ownsCurrentJob(job:JobLease,now:number):boolean;
  /** Stores the repository as queued and adds one import job unless one is already pending. */
  enqueueImport(request: ImportRequest, now: number): { repositoryId: number; jobId: number; created: boolean };
  /** Leases the next due job; a job whose lease expired is taken over with a new token. */
  claimJob(now: number, leaseMs: number, options?: ClaimOptions): ImportJob | undefined;
  /** Place of the repository's waiting import in the fair order, starting at 1; undefined when none is waiting. */
  queuePosition(owner: string, name: string, now: number): number | undefined;
  extendLease(job: JobLease, now: JobClock, leaseMs: number): boolean;
  completeJob(job: JobLease, clock?:JobClock): boolean;
  retryJob(job: JobLease, reason: string, runAfter: number, clock?:JobClock): boolean;
  failJob(job: JobLease, reason: string, clock?:JobClock): boolean;
  /** Returns a leased job to the queue without consuming an attempt. */
  releaseJob(job: JobLease, runAfter: number, clock?:JobClock): boolean;
  /** Commits related import writes together only while the attempt owns its lease. */
  writeImport(job: ImportJob, write: () => void, clock?:JobClock): boolean;
  /** Publishes the imported merge and its index job together; undefined if the lease was lost. */
  publishImportedMerge(job: ImportJob, merge: MergeRecord, clock: JobClock): { created: boolean } | undefined;
  /** Queues indexing for an imported merge unless a job for it is pending or finished. */
  enqueueIndex(repositoryId: number, number: number, now: number, maxAttempts?: number): { jobId: number; created: boolean };
  /** Leases the next due indexing job; an expired lease is taken over with a new token. */
  claimIndexJob(now: number, leaseMs: number, options?: ClaimOptions): IndexJob | undefined;
  /** Records how far the claimed job has come; false when the attempt was superseded. */
  setIndexProgress(job: JobLease, done: number, total: number, clock?:JobClock): boolean;
  /** Publishes the snapshots and finishes the job in one transaction; nothing is written when the attempt was superseded. */
  publishIndex(job: JobLease, snapshots: PublishInput[], outcome: 'indexed' | 'partial', clock?:JobClock): boolean;
  /** Moves a waiting index job of the merge to the front of the queue; false when it was not waiting or already moved. */
  bumpIndex(owner: string, name: string, number: number): boolean;
  /** Queues an older completed index when its merge is opened. */
  reindexStale(owner: string, name: string, number: number, now: number): boolean;
  /** True when an index job is due or its lease expired, which keeps embedding jobs waiting. */
  indexDue(now: number): boolean;
  /**
   * Queues embedding for the repository's newest merges that have none yet, newest first. Called when a visitor
   * uses chat or search on the repository; returns how many jobs were added.
   */
  requestEmbedding(owner: string, name: string, now: number, merges?: number): number;
  /** Leases the next embedding job whose merge is indexed, unless an index job is due. */
  claimEmbedJob(now: number, leaseMs: number): EmbedJob | undefined;
  /**
   * Leases the next summary job: newest merge first, only when no import or index job is due, and skipping
   * repositories that already started `perRepositoryDaily` summaries on the UTC day of `now`.
   */
  claimSummaryJob(now: number, leaseMs: number, perRepositoryDaily: number): SummaryJob | undefined;
  /**
   * Queues view precompute jobs for indexed merges of repositories a visitor opened in the last 24 hours, newest
   * first, at most `viewJobsPerRepository` per repository. Skips merges already cached or with a view job pending.
   * Called after an index job finishes. Returns how many jobs were added.
   */
  enqueueViewJobs(repositoryId: number, now: number): number;
  /**
   * Leases the next view job: newest merge first, only when no import or index job is due, one at a time.
   * View jobs run before summary jobs.
   */
  claimViewJob(now: number, leaseMs: number): ViewJob | undefined;
  /** Queue length, running count and oldest waiting age for index and embedding jobs. */
  queueCounts(now: number): { index: QueueCounts; embed: QueueCounts };
  /** Input tokens sent for embedding on the UTC day of `now`, across all visitors. */
  embedTokensToday(now?: number): number;
  /** Adds input tokens to the UTC day of `now`. */
  addEmbedTokens(tokens: number, now?: number): void;
  jobState(jobId: number): JobState | undefined;
  setRepositoryStatus(repositoryId: number, status: ImportStatus, reason?: string): void;
  /** A terminal history reason, only after a listed target retry has settled and no history import is pending. */
  settledHistoryReason(repositoryId: number, number: number): string | undefined;
  mergeStatuses(repositoryId: number, historyOnly?: boolean): Map<number, ImportStatus>;
  importCursor(repositoryId: number, branch: string): ImportCursor | undefined;
  saveImportCursor(repositoryId: number, branch: string, cursor: ImportCursor): void;
  /** Earliest merge time among merges that are not yet imported, if any. */
  earliestUnfinished(repositoryId: number): string | undefined;
  /** Records that the repository was just used, for least-recently-used eviction. */
  touchRepository(owner: string, name: string, now: number, artifactKey?:string, memberScope?:RepositoryMemberScope): void;
  /** The least recently used repository without a queued or running job, other than the excluded one. */
  evictionCandidate(exclude?: { owner: string; name: string }): { owner: string; name: string; artifactKey?:string } | undefined;
  /** Records the default branch learned after the import was queued, and points a job without a branch at it. */
  setDefaultBranch(job: ImportJob, defaultBranch: string, clock?:JobClock): boolean;
  /** Deletes a repository with its merges, jobs, cursors and graph snapshots. */
  removeRepository(owner: string, name: string, expectedArtifactKey?: string): boolean;
  /** Rechecks the existing active-job protection atomically before logical cache eviction. */
  evictRepository(owner: string, name: string, expectedArtifactKey?: string): boolean;
  /** Records the fetched tip of the tracked branch and makes the repository browsable. */
  setBrowsable(repositoryId: number, headRevision: string): void;
  /** True when the repository's branch tip is known. */
  hasHead(repositoryId: number): boolean;
  /** Records the size of a repository's Git data, measured after a fetch. */
  setGitBytes(repositoryId: number, bytes: number): void;
  /** Bytes of Git data tracked across every repository; repositories not yet measured count as zero. */
  gitBytes(): number;
  /** Tracked Git data size of one repository. */
  repositoryGitBytes(owner: string, name: string): number;
  /** Repositories whose Git data size has never been recorded. */
  unmeasuredRepositories(): { id: number; owner: string; name: string; artifactKey?:string }[];
  /** Inserts a merge; an existing ready or partial merge is never changed. */
  saveMerge(repositoryId: number, merge: MergeRecord, historyListed?: boolean): void;
  includeInHistory(repositoryId: number, numbers: number[]): void;
  importTarget(repositoryId: number, number: number): { number: number; mergedAt: string; title?: string; author?: string } | undefined;
  setTargetImportState(repositoryId: number, number: number, status: 'queued' | 'failed', reason: string): void;
}

export function openStore(path: string = defaultDatabasePath, seed: RepositoryRecord[] = [], options: { verifiedRuntime?: boolean } = {}): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  // A crash may leave committed pages in the WAL. Read the SQLite snapshot
  // before opening a writable handle that could checkpoint it on close.
  if (path !== ':memory:' && existsSync(path + '-wal')) {
    const probe = new DatabaseSync(path, { readOnly: true, timeout: 500 });
    try { supportedSchemaVersion(probe); } finally { probe.close(); }
  }
  const db = new DatabaseSync(path, { timeout: 500 });
  let namespaceEnforced=false;
  try {
    supportedSchemaVersion(db);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    namespaceEnforced = migrate(db, options.verifiedRuntime === true);
    if (namespaceEnforced&&seed.length)throw new Error('A verified runtime cannot seed unverified repository content.');
    if (seed.length) seedCatalog(db, seed);
  } catch (error) {
    db.close();
    throw error;
  }

  // Query-only validation for persisted literal branch bytes. A corrupt TEXT
  // value must not become an accepted branch through replacement decoding.
  db.function('rm_literal_branch', {deterministic:true}, (value,raw) =>
    isLiteralBranch(value)&&raw instanceof Uint8Array&&Buffer.from(raw).equals(Buffer.from(value,'utf8'))?1:0);
  const lifecycle = createRepositoryLifecycle(db);
  const storageCapacity=createStorageCapacityLedger(db);
  const graph = createGraphStore(db);
  const embeddings = createEmbeddingStore(db);
  const summaries = createSummaryStore(db);
  const viewCache = createViewCache(db);
  const selectRepositories = db.prepare(
    'SELECT id, owner, name, default_branch, branch, status, failure_reason, head_revision, artifact_key FROM repositories WHERE identity_blocked=0 ORDER BY owner, name',
  );
  const selectMerges = db.prepare(
    'SELECT number, url, before, landed, basis, merged_at, title, author, status, reason, label FROM merges WHERE repository_id = ? ORDER BY number',
  );

  const selectIndexJobs = db.prepare(
    `SELECT merge_number, status, outcome, failure_reason, progress_done, progress_total, index_version,artifact_data_epoch
     FROM import_jobs WHERE repository_id = ? AND kind = 'index' ORDER BY id`,
  );
  const selectStaleIndex = db.prepare(
    `SELECT j.id,j.repository_id,j.status,j.index_version,j.artifact_data_epoch FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
     WHERE r.owner = ? AND r.name = ? AND j.merge_number = ? AND j.kind = 'index' AND r.identity_blocked=0
       AND (? IS NULL OR ('artifact:' || r.artifact_key)=?)
     ORDER BY j.id DESC LIMIT 1`,
  );
  const indexOf = (row: Record<string, unknown>): MergeIndex => {
    if(row.artifact_data_epoch===0 || (row.status==='done' && row.index_version!==indexerVersion)) return {status:'inventory-ready'};
    const progress = { done: Number(row.progress_done), total: Number(row.progress_total) };
    const reason = row.failure_reason ? String(row.failure_reason) : undefined;
    switch (row.status) {
      case 'running':
        return { status: 'indexing', progress };
      case 'done':
        return { status: (row.outcome === 'partial' ? 'partial' : 'indexed') as IndexStatus, ...(reason ? { reason } : {}) };
      case 'failed':
        return { status: 'failed', ...(reason ? { reason } : {}) };
      default:
        return { status: 'inventory-ready' };
    }
  };

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const scopedTransaction = <T>(work:()=>T):T => db.isTransaction ? work() : transaction(work);
  const atAddress=db.prepare(`SELECT id,owner,name,upstream_id,artifact_key,identity_blocked,branch,default_branch FROM repositories
    WHERE owner=? COLLATE NOCASE AND name=? COLLATE NOCASE ORDER BY identity_blocked DESC,id LIMIT 2`);
  // Run under the caller's write transaction. A newly bound identity must not
  // inherit any slug-keyed derived data left by a deleted legacy catalog entry.
  const archiveOrphans = (repository:string) => {
    if(namespaceEnforced)return; // The migration inventory already retained every historical key.
    for(const table of orphanDerivedTables)archiveFoldedRepository(db,table,repository);
  };
  const clearDerived = (repository:string) => {
    db.prepare('DELETE FROM graph_snapshots WHERE repository = ?').run(repository);
    graph.removeParses(repository);
    // Eviction can discard this current generation's own unshared vectors,
    // never globally sweep retained/orphan historical vectors.
    db.prepare("DELETE FROM embedding_vectors WHERE kind='code' AND content_hash IN "+
      "(SELECT content_hash FROM embedding_units WHERE repository=?) AND NOT EXISTS "+
      "(SELECT 1 FROM embedding_units u WHERE u.content_hash=embedding_vectors.content_hash AND u.repository<>?)")
      .run(repository,repository);
    db.prepare('DELETE FROM embedding_units WHERE repository=?').run(repository);
    db.prepare('DELETE FROM embedding_progress WHERE repository=?').run(repository);
    summaries.removeRepository(repository);
    viewCache.removeRepository(repository);
  };
  // This is the existing nomination policy, not a broader retention policy.
  const evictionProtectedJob = `(
    (j.kind NOT IN ('embed', 'summary', 'view') AND j.status IN ('queued', 'running'))
    OR (j.kind = 'view' AND j.status = 'running' AND j.lease_expires_at > ?)
  )`;
  const protectedEvictionJob = db.prepare(`SELECT 1 FROM import_jobs j WHERE j.repository_id=? AND ${evictionProtectedJob} LIMIT 1`);
  const removeCatalogRepository = (owner:string,name:string,expectedArtifactKey:string|undefined,eviction:boolean) =>
    transaction(() => {
      const matching=atAddress.all(owner,name);
      if(matching.length>1)return false;
      const row=matching[0];
      if(!row){
        if(eviction)return false;
        // Only a new, unconfigured fixture orphan may be cleaned up by exact key.
        // A missing verified slot or a registered retained key is never deletion authority.
        const slug=owner+'/'+name;
        if(!namespaceEnforced&&expectedArtifactKey===undefined&&!lifecycle.wasRetired(owner,name)&&!lifecycle.isRetainedKey(slug)){
          clearDerived(slug);
        }
        return false;
      }
      if(row.owner!==owner||row.name!==name||row.identity_blocked===1||(row.artifact_key??undefined)!==expectedArtifactKey || (namespaceEnforced&&!row.artifact_key))return false;
      // The nomination was a read outside this write transaction. A peer may
      // have queued or claimed protected work since then. Refuse before any
      // derived/catalogue writes, using the same policy and clock as selection.
      if(eviction&&protectedEvictionJob.get(row.id,Date.now()))return false;
      clearDerived(row.artifact_key!=null?'artifact:'+String(row.artifact_key):owner+'/'+name);
      return db.prepare('DELETE FROM repositories WHERE id=?').run(row.id).changes===1;
    });
  const conflict=()=>new AppError('conflict','Repository identity changed or could not be confirmed. Its saved contents were not reused.');
  const branchConflict=()=>new AppError('conflict','The tracked branch changed or does not match this import. Its saved contents were not reused.');
  const capturedBranch=db.prepare("SELECT branch FROM repositories WHERE id=? AND owner=? COLLATE BINARY AND name=? COLLATE BINARY AND artifact_key=? AND upstream_id=? AND identity_blocked=0 AND NOT EXISTS(SELECT 1 FROM retired_repository_addresses a WHERE a.repository_id=repositories.id)");
  const importBranchForBinding=(binding:Pick<AccessIdentity,'repositoryId'|'upstreamId'|'artifactKey'|'owner'|'name'>)=>{
    if(!Number.isSafeInteger(binding.repositoryId)||binding.repositoryId<=0||!Number.isSafeInteger(binding.upstreamId)||binding.upstreamId<=0||
      typeof binding.owner!=='string'||typeof binding.name!=='string'||typeof binding.artifactKey!=='string'||!binding.artifactKey)return undefined;
    const value=capturedBranch.get(binding.repositoryId,binding.owner,binding.name,binding.artifactKey,binding.upstreamId)?.branch;
    return isLiteralBranch(value)?value:undefined;
  };
  const branchMatches=db.prepare("SELECT 1 FROM repositories WHERE id=? AND owner=? COLLATE BINARY AND name=? COLLATE BINARY AND artifact_key=? AND upstream_id=? AND identity_blocked=0 AND branch=? COLLATE BINARY AND NOT EXISTS(SELECT 1 FROM import_jobs j WHERE j.repository_id=repositories.id AND j.kind='import' AND j.status IN ('queued','running') AND j.branch<>repositories.branch COLLATE BINARY)");
  const mismatchedSavedBranch=db.prepare("SELECT 1 FROM visitor_saved_repository_addresses WHERE visitor_id=? AND repository_id=? AND artifact_key=? AND branch IS NOT ? LIMIT 1");

  const matchesImportBranch=(binding:Pick<AccessIdentity,'repositoryId'|'upstreamId'|'artifactKey'|'owner'|'name'>,branch:string)=>
    isLiteralBranch(branch)&&!!branchMatches.get(binding.repositoryId,binding.owner,binding.name,binding.artifactKey,binding.upstreamId,branch);
  const matchesImportMemberBranch=(visitorId:string,binding:Pick<AccessIdentity,'repositoryId'|'upstreamId'|'artifactKey'|'owner'|'name'>,branch:string,membershipEpoch?:number)=>{
    if(!isLiteralBranch(branch)||mismatchedSavedBranch.get(visitorId,binding.repositoryId,binding.artifactKey,branch))return false;
    if(membershipEpoch===undefined)return true;
    const member=lifecycle.memberIdentity(visitorId,binding.owner,binding.name);
    return !!member&&member.repositoryId===binding.repositoryId&&member.upstreamId===binding.upstreamId&&
      member.artifactKey===binding.artifactKey&&member.owner===binding.owner&&member.name===binding.name&&
      member.membershipEpoch===membershipEpoch&&!member.blocked;
  };

  // Queue actions reached from a verified request carry its exact original
  // artifact and access assertion. Recheck inside the existing write lock,
  // so rebind/expiry cannot authorize a write to a replacement slug.
  // Store-level unscoped fixture/internal callers keep their existing API.
  const queueScope = (owner: string, name: string) => {
    const captured = currentRepositoryFence();
    const check = () => {
      if (currentRepositoryFence() !== captured || (captured && captured.repository !== owner + '/' + name))
        throw conflict();
      assertRepositoryFence();
    };
    check();
    return { dataKey: captured?.dataKey ?? null, check };
  };
  const jobArtifact=(r:Record<string,unknown>)=> r.artifact_key==null?{}:{artifactKey:String(r.artifact_key),upstreamId:Number(r.upstream_id)};
  const toJob = (row: Record<string, unknown>, token: string, now:number): ImportJob => Object.freeze({
    kind:'import',claimedAt:now,trackedBranch:typeof row.repository_branch==='string'?row.repository_branch:null,
    id: Number(row.id),
    repositoryId: Number(row.repository_id),
    ...jobArtifact(row),
    owner: String(row.owner),
    name: String(row.name),
    branch: String(row.branch),
    limit: Number(row.merge_limit),
    mode: row.mode === 'older' ? 'older' : 'refresh',
    ...(row.merge_number != null ? { targetNumber: Number(row.merge_number) } : {}),
    attempt: Number(row.attempts) + 1,
    maxAttempts: Number(row.max_attempts),
    token,
  });
  const withIndex = (repositoryId: number, merges: Record<string, unknown>[]) => {
    const latest = new Map<number, MergeIndex>();
    for (const job of selectIndexJobs.all(repositoryId)) latest.set(Number(job.merge_number), indexOf(job));
    return merges.map((merge) => [merge, latest.get(Number(merge.number))] as const);
  };
  // The repository primary key is the seek key for this predicate. It is
  // shared by claim/due/exhaustion and all lease mutations. Stale legacy jobs
  // remain retained; they cannot change the state of another branch.
  const claimable = (job:string) => `EXISTS(SELECT 1 FROM repositories r
    WHERE r.id=${job}.repository_id AND r.identity_blocked=0
      AND NOT EXISTS(SELECT 1 FROM retired_repository_addresses a WHERE a.repository_id=r.id)
      AND ((r.artifact_key IS NULL AND r.upstream_id IS NULL AND ${namespaceEnforced?0:1}=1)
        OR (typeof(r.artifact_key)='text' AND length(r.artifact_key)>0
          AND typeof(r.upstream_id)='integer' AND r.upstream_id BETWEEN 1 AND 9007199254740991
          AND rm_literal_branch(r.branch,CAST(r.branch AS BLOB))=1
          AND (${job}.kind<>'import' OR ${job}.branch=r.branch COLLATE BINARY)))
      AND ((${job}.kind='import' AND ${job}.mode IN ('refresh','older'))
        OR (${job}.kind IN ('index','embed','summary','view') AND ${job}.artifact_data_epoch=1 AND ${job}.branch='')))`;
  const attemptOwned = "id=? AND attempt_token=? AND status='running'";
  const identityOwned = `kind=? AND repository_id=? AND claimed_at=? AND attempts=?
    AND merge_number IS ? AND (kind<>'import' OR mode=?)
    AND ${claimable('import_jobs')}
    AND EXISTS(SELECT 1 FROM repositories r WHERE r.id=import_jobs.repository_id
      AND r.owner=? COLLATE BINARY AND r.name=? COLLATE BINARY
      AND r.artifact_key IS ? AND r.upstream_id IS ?
      AND (r.artifact_key IS NULL OR r.branch=? COLLATE BINARY))`;
  const owned = `${attemptOwned} AND lease_expires_at>? AND claimed_at<=? AND ${identityOwned}`;
  const identityArgs = (job:JobLease) => {
    if(!positiveJobId(job.id)||!positiveJobId(job.repositoryId)||!positiveJobId(job.attempt)||
      !jobTime(job.claimedAt)||typeof job.token!=='string'||!job.token||
      typeof job.owner!=='string'||typeof job.name!=='string')return undefined;
    if(job.kind!=='import'&&job.kind!=='index'&&job.kind!=='embed'&&job.kind!=='summary'&&job.kind!=='view')return undefined;
    const bound=job.artifactKey!==undefined||job.upstreamId!==undefined;
    if(bound&&(!positiveJobId(job.upstreamId)||typeof job.artifactKey!=='string'||!job.artifactKey||
      !isLiteralBranch(job.trackedBranch)||(job.kind==='import'&&job.branch!==job.trackedBranch)))return undefined;
    if(!bound&&namespaceEnforced)return undefined;
    const target=job.kind==='import'?job.targetNumber??null:job.number;
    if((target===null&&job.kind!=='import')||(target!==null&&!positiveJobId(target)))return undefined;
    return [job.kind,job.repositoryId,job.claimedAt,job.attempt,target,job.kind==='import'?job.mode:null,
      job.owner,job.name,job.artifactKey??null,job.upstreamId??null,job.trackedBranch] as const;
  };
  // Existing unconfigured fixture clocks are deliberately logical. Every
  // production worker passes its clock; verified stores default to wall time.
  const readJobClock=(job:JobLease,clock?:JobClock)=>typeof clock==='function'?clock():clock??(namespaceEnforced?Date.now():job.claimedAt);
  const leaseArgs=(job:JobLease,clock?:JobClock)=>{
    const identity=identityArgs(job),now=readJobClock(job,clock);
    return identity&&jobTime(now)?[job.id,job.token,now,now,...identity] as const:undefined;
  };
  const ownsAttemptStmt=db.prepare('SELECT 1 FROM import_jobs WHERE '+owned);
  const ownsAttempt=(job:JobLease,clock?:JobClock)=>{
    const args=leaseArgs(job,clock);return !!args&&!!ownsAttemptStmt.get(...args);
  };
  const ownsJob = (job: JobLease,clock?:JobClock) => {
    assertRepositoryFence();
    return ownsAttempt(job,clock);
  };
  const enqueueIndex = (repositoryId: number, number: number, now: number, maxAttempts = defaultIndexAttempts, visitorId: string | null = null, priority = 0) => {
    const known = db
      .prepare(
        `SELECT id FROM import_jobs WHERE repository_id = ? AND kind = 'index' AND merge_number = ?
         AND artifact_data_epoch=1 AND status IN ('queued', 'running', 'done') ORDER BY id LIMIT 1`,
      )
      .get(repositoryId, number);
    if (known) return { jobId: Number(known.id), created: false };
    const inserted = db
      .prepare(
        `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number, visitor_id, priority)
         VALUES (?, '', 0, 'queued', ?, ?, 'index', ?, ?, ?)`,
      )
      .run(repositoryId, maxAttempts, now, number, visitorId, priority);
    return { jobId: Number(inserted.lastInsertRowid), created: true };
  };

  /**
   * Claims the next eligible job. Expired leases come first, then requested merges, ordinary jobs, and idle jobs.
   * The index repository limit applies at every priority so a single repository cannot monopolize the worker pool.
   */
  const nextFair = (kind: 'import' | 'index', now: number, { perVisitor = 0, perRepository = 0 }: ClaimOptions): number | undefined => {
    const join = kind === 'index' ? 'JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number' : '';
    const atCapacity = new Set(
      perRepository > 0
        ? db.prepare(
            `SELECT repository_id FROM import_jobs
             WHERE kind = ? AND status = 'running' AND lease_expires_at > ?
             GROUP BY repository_id HAVING COUNT(*) >= ?`,
          ).all(kind, now, perRepository).map((row) => Number(row.repository_id))
        : [],
    );
    const expired = db
      .prepare(`SELECT j.id, j.repository_id FROM import_jobs j ${join} WHERE j.kind = ? AND ${claimable('j')} AND j.status = 'running' AND j.lease_expires_at <= ? ORDER BY j.id`)
      .all(kind, now)
      .find((row) => !atCapacity.has(Number(row.repository_id)));
    if (expired) return Number(expired.id);
    const rows = db
      .prepare(
        `SELECT j.id, j.priority, j.repository_id, COALESCE(j.visitor_id, '') AS visitor, j.run_after FROM import_jobs j ${join}
         WHERE j.kind = ? AND ${claimable('j')} AND j.status = 'queued' AND j.run_after <= ?`,
      )
      .all(kind, now)
      .filter((row) => !atCapacity.has(Number(row.repository_id)))
      .map((row) => ({
        id: Number(row.id),
        priority: Number(row.priority),
        visitor: String(row.visitor),
        runAfter: Number(row.run_after),
        ...(kind === 'index' ? { group: String(row.repository_id) } : {}),
      }));
    if (!rows.length) return undefined;
    const requested = rows.filter((row) => row.priority > 0).sort((a, b) => b.priority - a.priority || a.id - b.id)[0];
    if (requested) return requested.id;
    const { served, running } = visitorLoad(kind, now);
    const ordinary = fairOrder(rows.filter((row) => row.priority === 0), served, running, perVisitor)[0];
    return ordinary ?? fairOrder(rows.filter((row) => row.priority === -1), served, running, perVisitor)[0];
  };
  const visitorLoad = (kind: 'import' | 'index', now: number) => {
    const served = new Map<string, number>();
    const running = new Map<string, number>();
    const key = kind === 'index' ? 'CAST(repository_id AS TEXT)' : "COALESCE(visitor_id, '')";
    for (const row of db
      .prepare(`SELECT ${key} AS name, MAX(claimed_at) AS served FROM import_jobs WHERE kind = ? AND claimed_at IS NOT NULL GROUP BY ${key}`)
      .all(kind)) {
      served.set(String(row.name), Number(row.served));
    }
    for (const row of db
      .prepare(
        `SELECT COALESCE(visitor_id, '') AS visitor, COUNT(*) AS running FROM import_jobs
         WHERE kind = ? AND status = 'running' AND lease_expires_at > ? GROUP BY COALESCE(visitor_id, '')`,
      )
      .all(kind, now)) {
      running.set(String(row.visitor), Number(row.running));
    }
    return { served, running };
  };
  const indexDue = (now: number) =>
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM import_jobs j JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
           WHERE j.kind = 'index' AND ${claimable('j')} AND ((j.status = 'queued' AND j.run_after <= ?) OR (j.status = 'running' AND j.lease_expires_at <= ?)) LIMIT 1`,
        )
        .get(now, now),
    );
  /** Queues a summary for a freshly indexed merge when it is among the repository's newest and a visitor has the repository open. */
  const enqueueSummary = (repositoryId: number, number: number) => {
    if (!db.prepare('SELECT 1 FROM collection_entries WHERE repository_id = ? LIMIT 1').get(repositoryId)) return;
    const newest = db
      .prepare(`SELECT number FROM merges WHERE repository_id = ? AND status IN ('ready', 'partial') ORDER BY merged_at DESC, number DESC LIMIT ?`)
      .all(repositoryId, summaryMergeCount);
    if (!newest.some((row) => Number(row.number) === number)) return;
    const known = db
      .prepare("SELECT 1 FROM import_jobs WHERE repository_id = ? AND kind = 'summary' AND artifact_data_epoch=1 AND merge_number = ? AND status IN ('queued', 'running', 'done')")
      .get(repositoryId, number);
    if (known) return;
    db.prepare(
      `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number)
       VALUES (?, '', 0, 'queued', ?, 0, 'summary', ?)`,
    ).run(repositoryId, defaultSummaryAttempts, number);
  };
  /** Enqueues view precompute jobs for indexed merges of one repository that a visitor has open. Called without a transaction. */
  const insertViewJobs = (repositoryId: number, now: number, completingIndex?:number): number => {
    const since = now - 24 * 60 * 60 * 1000;
    const active = db.prepare(
      `SELECT 1 FROM collection_entries e JOIN repositories r ON r.id = e.repository_id
       WHERE r.id = ? AND MAX(e.added_at, COALESCE(r.last_used_at, 0)) >= ? LIMIT 1`,
    ).get(repositoryId, since);
    if (!active) return 0;
    const candidates = db.prepare(
      `SELECT m.number FROM merges m
       WHERE m.repository_id = ? AND m.status IN ('ready', 'partial')
         AND (m.number=? OR EXISTS (
           SELECT 1 FROM import_jobs i WHERE i.repository_id = m.repository_id AND i.kind = 'index'
             AND i.merge_number = m.number AND i.status = 'done' AND i.artifact_data_epoch=1 AND i.index_version=?
         ))
       ORDER BY m.merged_at DESC, m.number DESC LIMIT ?`,
    ).all(repositoryId,completingIndex??null,indexerVersion,viewJobsPerRepository);
    const latest = candidates.map((row) => Number(row.number));
    const keep = latest.length ? `AND merge_number NOT IN (${latest.map(() => '?').join(', ')})` : '';
    db.prepare(`DELETE FROM import_jobs WHERE repository_id = ? AND kind = 'view' AND artifact_data_epoch=1 AND status = 'queued' ${keep}`)
      .run(repositoryId, ...latest);

    const insert = db.prepare(
      `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number)
       SELECT ?, '', 0, 'queued', ?, 0, 'view', ?
       WHERE NOT EXISTS (
         SELECT 1 FROM import_jobs WHERE repository_id = ? AND kind = 'view' AND artifact_data_epoch=1 AND merge_number = ?
       )`,
    );
    let added = 0;
    for (const number of latest) {
      added += Number(insert.run(repositoryId, defaultViewAttempts, number, repositoryId, number).changes);
    }
    return added;
  };
  const hasCurrentIndex=(repositoryId:number,number:number):boolean=>!!db.prepare(
    "SELECT 1 FROM import_jobs WHERE repository_id=? AND merge_number=? AND kind='index' AND artifact_data_epoch=1 AND status='done' AND index_version=?")
    .get(repositoryId,number,indexerVersion);
  const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

  // Chat and overview tokens count against one daily total: chat tokens are tallied in sie_budget, overview tokens in sie_usage.
  const usageLog = createSieUsageStore(db);
  const tally = createSieBudget(db);
  const sharedUsage: SieUsageStore = {
    ...usageLog,
    usageToday(at) {
      const used = usageLog.usageToday(at);
      const chat = tally.today(at);
      return { ...used, inputTokens: used.inputTokens + chat.input, outputTokens: used.outputTokens + chat.output };
    },
  };
  const sharedBudget: SieBudget = {
    add: tally.add,
    today(at) {
      const used = sharedUsage.usageToday(at);
      return { input: used.inputTokens, output: used.outputTokens };
    },
    remaining(limits, at) {
      const used = sharedBudget.today(at);
      return { input: Math.max(0, limits.dailyInputTokens - used.input), output: Math.max(0, limits.dailyOutputTokens - used.output) };
    },
    exhausted(limits, at) {
      const left = sharedBudget.remaining(limits, at);
      return left.input <= 0 || left.output <= 0;
    },
  };

  const store: Store = {
    legacyImportId(owner,name){
      const rows=atAddress.all(owner,name);
      return rows.length===1&&rows[0].artifact_key===null&&rows[0].identity_blocked===0?Number(rows[0].id):undefined;
    },
    importIdentity(owner,name){
      const rows=atAddress.all(owner,name);
      if(rows.length>1)throw conflict();
      const r=rows[0];
      return !r||r.artifact_key===null?undefined:{repositoryId:Number(r.id),upstreamId:Number(r.upstream_id),artifactKey:String(r.artifact_key),blocked:r.identity_blocked===1};
    },
    blockImportIdentity(repositoryId,artifactKey){transaction(()=>lifecycle.retire(repositoryId,artifactKey,Date.now()));},
    accessIdentity: lifecycle.accessIdentity,
    wasRetired: lifecycle.wasRetired,
    memberIdentity: lifecycle.memberIdentity,
    savedAddresses: lifecycle.savedAddresses,
    retireIdentity: (repositoryId,artifactKey)=>transaction(()=>lifecycle.retire(repositoryId,artifactKey,Date.now())),
    reserveVisibilityCheck: (nowMs,maxChecksPerHour)=>transaction(()=>lifecycle.reserveVisibilityCheck(nowMs,maxChecksPerHour)),
    pauseVisibilityChecks: untilMs=>transaction(()=>lifecycle.pauseVisibilityChecks(untilMs)),
    getStorageCapacity: storageCapacity.getStorageCapacity,
    reserveStorageCapacity: (record,validate)=>transaction(()=>storageCapacity.reserveStorageCapacity(record,validate)),
    storageReservationExists: storageCapacity.storageReservationExists,
    releaseStorageCapacity: (id,hostId,bootId)=>transaction(()=>storageCapacity.releaseStorageCapacity(id,hostId,bootId)),
    cleanupPreviousStorageBoot: (hostId,bootId)=>transaction(()=>storageCapacity.cleanupPreviousStorageBoot(hostId,bootId)),
    ownsCurrentJob: (job,now)=>!!job.artifactKey&&ownsAttempt(job,now),
    graph: scopeGraphStore(graph,scopedTransaction,namespaceEnforced),
    sieUsage: sharedUsage,
    sieBudget: sharedBudget,
    sieCache: scopeSieCache(createSieCache(db),scopedTransaction,namespaceEnforced),
    embeddings: scopeEmbeddingStore(embeddings,scopedTransaction,namespaceEnforced),
    summaries: scopeSummaryStore(summaries,scopedTransaction,namespaceEnforced),
    viewCache: scopeViewCache(viewCache,scopedTransaction,namespaceEnforced),
    hasRequestedImport: (owner, name, number) => Boolean(db.prepare(
      `SELECT 1 FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
       WHERE r.owner = ? AND r.name = ? AND j.kind = 'import' AND j.merge_number = ? AND j.status IN ('queued','running') LIMIT 1`,
    ).get(owner, name, number)),
    repositorySummaries: createCollectionSummaryReader(db),
    memberMerge: createSelectedMergeReader(db,indexOf),
    memberHistoryPage: createMemberHistoryPageReader(db,indexOf),
    memberRevision: createMemberRevisionReader(db),
    ...createImportAdmissionReader(db),
    repositories: () => {
      const olderRepositories = new Set(
        db
          .prepare(
            `SELECT r.id FROM repositories r JOIN import_cursors c
               ON c.repository_id = r.id AND c.branch = COALESCE(r.branch, r.default_branch)
             WHERE c.exhausted = 0`,
          )
          .all()
          .map((row) => Number(row.id)),
      );
      return selectRepositories.all().map((row) => {
        const merges = withIndex(row.id as number, selectMerges.all(row.id as number));
        const settled = merges.filter(([merge]) => ['ready', 'partial', 'failed'].includes(String(merge.status))).length;
        const record:RepositoryRecord = {
        owner: String(row.owner),
        name: String(row.name),
        defaultBranch: String(row.default_branch),
        status: String(row.status),
        ...(row.branch ? { branch: String(row.branch) } : {}),
        ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
        ...(row.head_revision ? { headRevision: String(row.head_revision) } : {}),
        ...(merges.length ? { mergeProgress: { done: settled, total: merges.length } } : {}),
        ...(olderRepositories.has(Number(row.id)) ? { olderAvailable: true } : {}),
        merges: merges.map(([merge, index]) => ({
          number: Number(merge.number),
          url: String(merge.url),
          before: String(merge.before),
          landed: String(merge.landed),
          ...(merge.basis ? { basis: merge.basis as MergeBasis } : {}),
          ...(merge.merged_at ? { mergedAt: String(merge.merged_at) } : {}),
          ...(merge.title ? { title: String(merge.title) } : {}),
          ...(merge.author ? { author: String(merge.author) } : {}),
          status: merge.status as ImportStatus,
          ...(merge.reason ? { reason: String(merge.reason) } : {}),
          ...(merge.label ? { label: String(merge.label) } : {}),
          ...(index ? { index } : {}),
        })),
        };
        if(row.artifact_key!=null)Object.defineProperty(record,'artifactKey',{value:String(row.artifact_key),enumerable:false});
        return record;
      });
    },
    close: () => db.close(),

    pruneVisitors: (now, maxAgeMs) =>
      db
        .prepare(
          `DELETE FROM visitors WHERE COALESCE(active_at, created_at) <= ?
           AND NOT EXISTS (SELECT 1 FROM collection_entries e WHERE e.visitor_id = visitors.id)
           AND NOT EXISTS (SELECT 1 FROM visitor_saved_repository_addresses s WHERE s.visitor_id=visitors.id)`,
        )
        .run(now - maxAgeMs).changes as number,

    visitorCount: () => Number(db.prepare('SELECT COUNT(*) AS total FROM visitors').get()?.total ?? 0),

    members: (visitorId) =>
      new Set(
        db
          .prepare(
            `SELECT r.owner, r.name FROM collection_entries e JOIN repositories r ON r.id = e.repository_id WHERE e.visitor_id = ? AND r.identity_blocked=0`,
          )
          .all(visitorId)
          .map((row) => `${row.owner}/${row.name}`),
      ),

    add: (visitorId, owner, name) =>
      transaction(() => {
        if(namespaceEnforced)return false;
        const now = Date.now();
        const repository = db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ? AND identity_blocked=0').get(owner, name);
        if (!repository) return false;
        db.prepare('INSERT OR IGNORE INTO visitors (id, created_at, active_at) VALUES (?, ?, ?)').run(visitorId, now, now);
        db.prepare('UPDATE visitors SET active_at = ? WHERE id = ?').run(now, visitorId);
        db.prepare('INSERT OR IGNORE INTO collection_entries (visitor_id, repository_id, added_at) VALUES (?, ?, ?)').run(visitorId, repository.id, now);
        return lifecycle.save(visitorId,owner,name,now);
      }),

    addBound: (visitorId,binding) => !!store.addBoundReceipt(visitorId,binding),
    importBranchForBinding,
    importBranchMatches: matchesImportBranch,
    importMemberBranchMatches: matchesImportMemberBranch,
    addBoundReceipt: (visitorId,binding,admission) => transaction(()=>{
      const current=lifecycle.accessIdentity(binding.owner,binding.name);
      if(!current || current.repositoryId!==binding.repositoryId || current.artifactKey!==binding.artifactKey ||
        current.upstreamId!==binding.upstreamId || current.owner!==binding.owner || current.name!==binding.name || binding.blocked) return undefined;
      const check=()=>{
        admission?.assertCurrent();
        if(admission && (!matchesImportBranch(binding,admission.branch)||
          !matchesImportMemberBranch(visitorId,binding,admission.branch,admission.membershipEpoch)))throw branchConflict();
      };
      check();
      const now=Date.now();
      db.prepare('INSERT OR IGNORE INTO visitors (id,created_at,active_at) VALUES(?,?,?)').run(visitorId,now,now);
      db.prepare('UPDATE visitors SET active_at=? WHERE id=?').run(now,visitorId);
      db.prepare('INSERT OR IGNORE INTO collection_entries(visitor_id,repository_id,added_at) VALUES(?,?,?)').run(visitorId,current.repositoryId,now);
      if(!lifecycle.save(visitorId,current.owner,current.name,now))throw new Error('Repository membership was not saved atomically');
      const receipt=lifecycle.memberIdentity(visitorId,current.owner,current.name);
      if(!receipt)throw new Error('Repository membership receipt unavailable');
      check();
      return Object.freeze(receipt);
    }),

    remove: (visitorId, owner, name) =>
      transaction(() => {
        const removed=lifecycle.remove(visitorId,owner,name);
        if (removed) db.prepare('UPDATE visitors SET active_at = ? WHERE id = ?').run(Date.now(), visitorId);
        return removed;
      }),

    enqueueImport: (request, now) => {
      const result=transaction(() => {
        request.assertAdmission?.();
        if(namespaceEnforced&&request.upstreamId===undefined)return undefined;
        if(request.upstreamId!==undefined&&(!Number.isSafeInteger(request.upstreamId)||request.upstreamId<=0))throw new AppError('invalid','Invalid repository identity.');
        const matching=atAddress.all(request.owner,request.name);
        const saved=matching[0];
        if(matching.length>1||saved?.identity_blocked===1)return undefined;
        if(!saved && request.upstreamId===undefined && lifecycle.wasRetired(request.owner,request.name))return undefined;
        if(request.expectedRepositoryId!==undefined || request.expectedArtifactKey!==undefined){
          if(!Number.isSafeInteger(request.expectedRepositoryId)||!request.expectedArtifactKey||!saved||
             saved.id!==request.expectedRepositoryId||saved.artifact_key!==request.expectedArtifactKey)return undefined;
        }
        if(request.expectedLegacyId!==undefined && (!Number.isSafeInteger(request.expectedLegacyId)||
          request.expectedLegacyId<=0||saved?.id!==request.expectedLegacyId||saved.artifact_key!==null||request.upstreamId!==undefined))return undefined;
        if(saved && request.upstreamId!==undefined){
          if(saved.artifact_key===null)return undefined; // A slug-only cache has no trustworthy identity.
          if(saved.upstream_id!==request.upstreamId){
            lifecycle.retire(Number(saved.id),String(saved.artifact_key),now);
            return undefined; // Commit the fence before reporting conflict.
          }
        }
        if(saved&&(saved.owner!==request.owner||saved.name!==request.name))return undefined;
        // The current catalogue has one HEAD and one PR history per artifact.
        // An unrelated branch must not change the tracked branch of a saved artifact.
        const bound=!!saved?.artifact_key;
        const tracked=saved?(bound?saved.branch:(saved.branch??saved.default_branch)):undefined;
        if(bound&&!isLiteralBranch(tracked))throw branchConflict();
        const branch=request.branch??(typeof tracked==='string'&&tracked?tracked:request.defaultBranch);
        if((branch!==''||bound||request.upstreamId!==undefined)&&!isLiteralBranch(branch))throw branchConflict();
        if(typeof tracked==='string'&&tracked&&tracked!==branch)throw branchConflict();
        const admissionVisitor=request.admissionMember?.visitorId??request.visitorId;
        if(request.admissionMember&&request.visitorId&&request.visitorId!==request.admissionMember.visitorId)throw conflict();
        if(request.admissionMember?.membershipEpoch!==undefined&&!bound)throw conflict();
        if(bound&&saved&&admissionVisitor&&!matchesImportMemberBranch(admissionVisitor,{
          repositoryId:Number(saved.id),upstreamId:Number(saved.upstream_id),artifactKey:String(saved.artifact_key),owner:String(saved.owner),name:String(saved.name),
        },branch,request.admissionMember?.membershipEpoch))throw branchConflict();
        if(saved&&db.prepare("SELECT 1 FROM import_jobs WHERE repository_id=? AND kind='import' AND status IN ('queued','running') AND branch<>? COLLATE BINARY LIMIT 1").get(saved.id,branch))
          throw branchConflict();
        // A cached public identity observation is not authority to rewrite
        // recorded default metadata. Explicit branch and reopen preserve it.
        if(saved){if(!bound)db.prepare('UPDATE repositories SET default_branch=?,branch=? WHERE id=?').run(request.defaultBranch,branch,saved.id);}
        else {
          if(request.upstreamId!==undefined)archiveOrphans(request.owner+'/'+request.name);
          db.prepare(`INSERT INTO repositories(owner,name,default_branch,branch,status,upstream_id,artifact_key)
            VALUES(?,?,?,?,'queued',?,?)`).run(request.owner,request.name,request.defaultBranch,branch,request.upstreamId??null,
            request.upstreamId===undefined?null:randomUUID());
        }
        db.prepare('UPDATE repositories SET last_used_at = ? WHERE owner = ? AND name = ?').run(now, request.owner, request.name);
        const repositoryId = Number(
          db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ?').get(request.owner, request.name)?.id,
        );
        const pending = db
          .prepare("SELECT id FROM import_jobs WHERE repository_id = ? AND kind = 'import' AND merge_number IS ? AND status IN ('queued', 'running') ORDER BY id LIMIT 1")
          .get(repositoryId, request.target?.number ?? null);
        if (pending) {request.assertAdmission?.();return { repositoryId, jobId: Number(pending.id), created: false };}
        if (request.target) {
          const count = Number(db.prepare("SELECT count(*) AS n FROM import_jobs WHERE repository_id = ? AND kind = 'import' AND merge_number IS NOT NULL AND status IN ('queued', 'running')").get(repositoryId)?.n);
          if (count >= 8) throw new AppError('rate-limited', 'Several requested PRs are still being imported. Try again when one finishes.');
          store.saveMerge(repositoryId, request.target, false);
        } else db.prepare("UPDATE repositories SET status = 'queued', failure_reason = ? WHERE id = ?").run(request.reason ?? null, repositoryId);
        const inserted = db
          .prepare(
            `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, mode, visitor_id, merge_number)
             VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
          )
          .run(repositoryId, branch, request.limit ?? defaultMergeLimit, request.maxAttempts ?? defaultMaxAttempts, request.runAfter ?? now, request.mode ?? 'refresh', request.visitorId ?? null, request.target?.number ?? null);
        request.assertAdmission?.();
        return { repositoryId, jobId: Number(inserted.lastInsertRowid), created: true };
      });
      if(!result)throw conflict();
      return result;
    },

    claimJob: (now, leaseMs, options = {}) =>
      transaction(() => {
        if(!validLeaseTime(now,leaseMs))return undefined;
        const exhausted = db
          .prepare(
            `SELECT id,repository_id,merge_number FROM import_jobs WHERE kind='import' AND ${claimable('import_jobs')}
              AND status='running' AND lease_expires_at<=? AND attempts>=max_attempts`,
          )
          .all(now);
        for (const row of exhausted) {
          const reason = 'The import stopped responding too many times.';
          db.prepare("UPDATE import_jobs SET status = 'failed', failure_reason = ?, attempt_token = NULL WHERE id = ?").run(reason, row.id as number);
          if (row.merge_number == null) db.prepare("UPDATE repositories SET status = 'failed', failure_reason = ? WHERE id = ?").run(reason, row.repository_id as number);
          else db.prepare("UPDATE merges SET status = 'failed', reason = ? WHERE repository_id = ? AND number = ? AND status IN ('queued','importing')").run(reason, row.repository_id as number, row.merge_number as number);
        }
        // Never run a targeted import and a history import into the same bare Git repository concurrently.
        const next = nextFair('import', now, { ...options, perRepository: 1 });
        if (next === undefined) return undefined;
        const row = db.prepare(`SELECT j.*,r.branch repository_branch,r.owner,r.name,r.artifact_key,r.upstream_id
          FROM import_jobs j JOIN repositories r ON r.id=j.repository_id WHERE j.id=? AND ${claimable('j')}`).get(next);
        if(!row)return undefined;
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ? WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        if (row.merge_number == null) db.prepare("UPDATE repositories SET status = CASE WHEN head_revision IS NULL THEN 'importing' ELSE 'browsable' END WHERE id = ?").run(
          row.repository_id as number,
        );
        return toJob(row, token, now);
      }),

    queuePosition: (owner, name, now) => {
      const mine = db
        .prepare(
          `SELECT j.id FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
           WHERE r.owner = ? AND r.name = ? AND j.kind = 'import' AND ${claimable('j')} AND j.status = 'queued' ORDER BY j.id LIMIT 1`,
        )
        .get(owner, name);
      if (!mine) return undefined;
      const rows = db
        .prepare(`SELECT id,COALESCE(visitor_id,'') AS visitor,run_after FROM import_jobs WHERE kind='import' AND ${claimable('import_jobs')} AND status='queued'`)
        .all()
        .map((row) => ({ id: Number(row.id), visitor: String(row.visitor), runAfter: Math.max(now, Number(row.run_after)) }));
      const { served } = visitorLoad('import', now);
      const index = fairOrder(rows, served, new Map()).indexOf(Number(mine.id));
      return index < 0 ? undefined : index + 1;
    },

    extendLease: (job, clock, leaseMs) => scopedTransaction(()=>{
      assertRepositoryFence();
      const now=readJobClock(job,clock);
      if(!validLeaseTime(now,leaseMs))return false;
      const args=leaseArgs(job,now);
      return !!args&&db.prepare(`UPDATE import_jobs SET lease_expires_at=? WHERE ${owned}`)
        .run(now+leaseMs,...args).changes>0;
    }),

    completeJob: (job,clock) => scopedTransaction(()=>{
      if(!ownsJob(job,clock))return false;
      const args=leaseArgs(job,clock);
      return !!args&&db.prepare("UPDATE import_jobs SET status='done',attempt_token=NULL,lease_expires_at=NULL WHERE "+owned)
        .run(...args).changes>0;
    }),

    retryJob: (job,reason,runAfter,clock) => scopedTransaction(()=>{
      if(!ownsJob(job,clock))return false;
      const args=leaseArgs(job,clock);
      return !!args&&db.prepare("UPDATE import_jobs SET status='queued',run_after=?,failure_reason=?,attempt_token=NULL,lease_expires_at=NULL WHERE "+owned)
        .run(runAfter,reason,...args).changes>0;
    }),

    failJob: (job,reason,clock) => scopedTransaction(()=>{
      if(!ownsJob(job,clock))return false;
      const args=leaseArgs(job,clock);
      return !!args&&db.prepare("UPDATE import_jobs SET status='failed',failure_reason=?,attempt_token=NULL,lease_expires_at=NULL WHERE "+owned)
        .run(reason,...args).changes>0;
    }),

    releaseJob: (job,runAfter,clock) =>
      transaction(()=>{
        // Relinquishment may occur after a public proof expires. Do not
        // obtain a new proof, but still require the exact original live lease.
        const args=leaseArgs(job,clock);
        if(!args)return false;
        const released=db.prepare(`UPDATE import_jobs SET status='queued',run_after=?,attempts=attempts-1,
          attempt_token=NULL,lease_expires_at=NULL WHERE ${owned} RETURNING kind,repository_id,merge_number`)
          .get(runAfter,...args);
        if(released?.kind==='import'&&released.merge_number==null)store.setRepositoryStatus(job.repositoryId,'queued');
        return !!released;
      }),

    writeImport: (job,write,clock) =>
      transaction(()=>{
        if(job.kind!=='import'||!ownsJob(job,clock))return false;
        write();
        // A terminal operation consumed the token only after checking its
        // original grant; the production caller places it last in the callback.
        if(db.prepare('SELECT 1 FROM import_jobs WHERE '+attemptOwned).get(job.id,job.token)){
          if(!ownsJob(job,clock))throw conflict();
        }else{
          const identity=identityArgs(job);
          if(!identity||!db.prepare(`SELECT 1 FROM import_jobs WHERE id=? AND attempt_token IS NULL AND lease_expires_at IS NULL
            AND status IN ('done','queued','failed') AND ${identityOwned}`).get(job.id,...identity))throw conflict();
        }
        return true;
      }),

    publishImportedMerge: (job,merge,clock) =>
      transaction(()=>{
        if(job.kind!=='import'||(job.targetNumber!==undefined&&merge.number!==job.targetNumber)||!ownsJob(job,clock))return undefined;
        store.saveMerge(job.repositoryId,merge);
        const visitor=db.prepare('SELECT visitor_id FROM import_jobs WHERE id=?').get(job.id)?.visitor_id;
        const upfront=Number(db.prepare("SELECT COUNT(*) AS total FROM import_jobs WHERE repository_id=? AND kind='index' AND artifact_data_epoch=1 AND priority>=0").get(job.repositoryId)?.total);
        const result=enqueueIndex(job.repositoryId,merge.number,readJobClock(job,clock),defaultIndexAttempts,visitor?String(visitor):null,upfront<upfrontIndexCount?0:idlePriority);
        if(!ownsJob(job,clock))throw conflict();
        return result;
      }),

    enqueueIndex: (repositoryId, number, now, maxAttempts) =>
      transaction(() => enqueueIndex(repositoryId, number, now, maxAttempts)),

    claimIndexJob: (now, leaseMs, options = {}) =>
      transaction(() => {
        if(!validLeaseTime(now,leaseMs))return undefined;
        db.prepare(
          `UPDATE import_jobs SET status = 'failed', failure_reason = ?, attempt_token = NULL, lease_expires_at = NULL
           WHERE kind = 'index' AND ${claimable('import_jobs')} AND status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts`,
        ).run(indexStalled, now);
        const next = nextFair('index', now, options);
        if (next === undefined) return undefined;
        const row = db
          .prepare(
            `SELECT j.*, r.branch repository_branch,r.owner, r.name, r.artifact_key, r.upstream_id, m.before, m.landed FROM import_jobs j
             JOIN repositories r ON r.id = j.repository_id
             JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
             WHERE j.id = ?`,
          )
          .get(next)!;
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ?, progress_done = 0, progress_total = 0 WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        return Object.freeze({
          kind:'index',claimedAt:now,trackedBranch:typeof row.repository_branch==='string'?row.repository_branch:null,
          id: Number(row.id),
          repositoryId: Number(row.repository_id),
          ...jobArtifact(row),
          owner: String(row.owner),
          name: String(row.name),
          number: Number(row.merge_number),
          before: String(row.before),
          landed: String(row.landed),
          attempt: Number(row.attempts) + 1,
          maxAttempts: Number(row.max_attempts),
          token,
        });
      }),

    setIndexProgress: (job,done,total,clock) => scopedTransaction(()=>{
      assertRepositoryFence();
      if(job.kind!=='index')return false;
      const args=leaseArgs(job,clock);
      return !!args&&db.prepare(`UPDATE import_jobs SET progress_done=?,progress_total=? WHERE ${owned}`)
        .run(done,total,...args).changes>0;
    }),

    publishIndex: (job, snapshots, outcome,clock) =>
      transaction(() => {
        if (job.kind!=='index'||!ownsJob(job,clock)) return false;
        for (const snapshot of snapshots) store.graph.publishSnapshot(snapshot);
        assertRepositoryFence();
        // The index job remains owned until every dependent queue write
        // succeeds. Its known in-transaction completion participates in view
        // selection exactly as the done row did before; rollback on lease loss.
        enqueueSummary(job.repositoryId,job.number);
        insertViewJobs(job.repositoryId,Date.now(),job.number);
        if(!ownsJob(job,clock))throw conflict();
        const args=leaseArgs(job,clock);
        if(!args||db.prepare(`UPDATE import_jobs SET status='done',outcome=?,index_version=?,failure_reason=NULL,
          progress_done=progress_total,attempt_token=NULL,lease_expires_at=NULL WHERE ${owned}`)
          .run(outcome,indexerVersion,...args).changes!==1)throw conflict();
        return true;
      }),

    bumpIndex: (owner, name, number) => {
      const scope = queueScope(owner, name);
      const waiting = () => {
        scope.check();
        const row = db
          .prepare(
            `SELECT j.id FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
             WHERE r.owner = ? AND r.name = ? AND j.kind = 'index' AND j.artifact_data_epoch=1 AND j.merge_number = ? AND j.status = 'queued' AND j.priority <= 0
               AND r.identity_blocked=0 AND (? IS NULL OR ('artifact:' || r.artifact_key)=?)
             ORDER BY j.id LIMIT 1`,
          )
          .get(owner, name, number, scope.dataKey, scope.dataKey);
        scope.check();
        return row;
      };
      // Opening a merge asks again on every poll, so the common case must not take the write lock.
      if (!waiting()) return false;
      return transaction(() => {
        const row = waiting();
        if (!row) return false;
        const top = Number(db.prepare("SELECT COALESCE(MAX(priority), 0) AS top FROM import_jobs WHERE kind = 'index'").get()?.top);
        scope.check();
        db.prepare('UPDATE import_jobs SET priority = ? WHERE id = ?').run(top + 1, row.id as number);
        scope.check();
        return true;
      });
    },

    reindexStale: (owner, name, number, now) => {
      const scope = queueScope(owner, name);
      const latest = () => {
        scope.check();
        const row = selectStaleIndex.get(owner,name,number,scope.dataKey,scope.dataKey);
        scope.check();
        return row;
      };
      const job=latest();
      if(!job)return false;
      if(job.artifact_data_epoch===1 && job.index_version===indexerVersion)return false;
      if(job.artifact_data_epoch===1 && job.status!=='done')return job.status==='queued'||job.status==='running';
      return transaction(()=>{
        const current=latest();
        if(!current)return false;
        if(current.artifact_data_epoch===0){
          scope.check();
          enqueueIndex(Number(current.repository_id),number,now);
          scope.check();
          return true;
        }
        if(current.index_version===indexerVersion)return false;
        if(current.status!=='done')return current.status==='queued'||current.status==='running';
        scope.check();
        db.prepare("UPDATE import_jobs SET status='queued',run_after=?,attempts=0,outcome=NULL,failure_reason=NULL,claimed_at=NULL,progress_done=0,progress_total=0 WHERE id=?").run(now,Number(current.id));
        scope.check();
        return true;
      });
    },

    indexDue: (now) => indexDue(now),

    requestEmbedding: (owner, name, now, merges = 10) => {
      const scope = queueScope(owner, name);
      return transaction(() => {
        scope.check();
        const repository = db.prepare("SELECT id FROM repositories WHERE owner = ? AND name = ? AND identity_blocked=0 AND (? IS NULL OR ('artifact:' || artifact_key)=?)")
          .get(owner, name, scope.dataKey, scope.dataKey);
        scope.check();
        if (!repository) return 0;
        let added = 0;
        for (const merge of db
          .prepare(
            `SELECT number FROM merges m WHERE repository_id = ? AND status IN ('ready', 'partial')
             ORDER BY merged_at DESC, number DESC LIMIT ?`,
          )
          .all(repository.id as number, merges)) {
          if(namespaceEnforced&&!db.prepare("SELECT 1 FROM import_jobs WHERE repository_id=? AND kind='index' AND artifact_data_epoch=1 AND merge_number=? AND status='done' AND index_version=?").get(repository.id as number,merge.number as number,indexerVersion))continue;
          const known = db
            .prepare("SELECT id FROM import_jobs WHERE repository_id = ? AND kind = 'embed' AND artifact_data_epoch=1 AND merge_number = ? AND status IN ('queued', 'running', 'done')")
            .get(repository.id as number, merge.number as number);
          if (known) continue;
          scope.check();
          db.prepare(
            `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number)
             VALUES (?, '', 0, 'queued', ?, ?, 'embed', ?)`,
          ).run(repository.id as number, defaultEmbedAttempts, now, merge.number as number);
          added += 1;
        }
        scope.check();
        return added;
      });
    },

    claimEmbedJob: (now, leaseMs) =>
      transaction(() => {
        if(!validLeaseTime(now,leaseMs))return undefined;
        if (indexDue(now)) return undefined;
        db.prepare(
          `UPDATE import_jobs SET status = 'failed', failure_reason = 'Embedding stopped responding too many times.', attempt_token = NULL, lease_expires_at = NULL
           WHERE kind = 'embed' AND ${claimable('import_jobs')} AND status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts`,
        ).run(now);
        const expired = db.prepare(`SELECT id FROM import_jobs WHERE kind='embed' AND ${claimable('import_jobs')} AND status='running' AND lease_expires_at<=? ORDER BY id LIMIT 1`).get(now);
        let next = expired ? Number(expired.id) : undefined;
        if (next === undefined) {
          const rows = db
            .prepare(
              `SELECT j.id, j.repository_id, j.run_after FROM import_jobs j
               WHERE j.kind = 'embed' AND ${claimable('j')} AND j.status = 'queued' AND j.run_after <= ?
                 AND EXISTS (SELECT 1 FROM import_jobs i WHERE i.repository_id = j.repository_id AND i.kind = 'index'
                             AND i.merge_number = j.merge_number AND i.status = 'done' AND i.artifact_data_epoch=1 AND i.index_version=?)`,
            )
            .all(now,indexerVersion)
            .map((row) => ({ id: Number(row.id), visitor: '', group: String(row.repository_id), runAfter: Number(row.run_after) }));
          if (!rows.length) return undefined;
          next = fairOrder(rows, visitorLoad('index', now).served, new Map())[0];
        }
        const row = db
          .prepare(
            `SELECT j.*, r.branch repository_branch,r.owner, r.name, r.artifact_key, r.upstream_id, m.landed FROM import_jobs j
             JOIN repositories r ON r.id = j.repository_id
             JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
             WHERE j.id = ?`,
          )
          .get(next);
        if (!row) {
          db.prepare("UPDATE import_jobs SET status = 'failed', failure_reason = 'The merge is no longer stored.' WHERE id = ?").run(next);
          return undefined;
        }
        if(namespaceEnforced&&!hasCurrentIndex(Number(row.repository_id),Number(row.merge_number))){
          db.prepare("UPDATE import_jobs SET status='failed',attempt_token=NULL,lease_expires_at=NULL,failure_reason='A fresh verified index is required.' WHERE id=?").run(next);
          return undefined;
        }
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ? WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        return Object.freeze({
          kind:'embed',claimedAt:now,trackedBranch:typeof row.repository_branch==='string'?row.repository_branch:null,
          id: Number(row.id),
          repositoryId: Number(row.repository_id),
          ...jobArtifact(row),
          owner: String(row.owner),
          name: String(row.name),
          number: Number(row.merge_number),
          landed: String(row.landed),
          attempt: Number(row.attempts) + 1,
          maxAttempts: Number(row.max_attempts),
          token,
        });
      }),

    claimSummaryJob: (now, leaseMs, perRepositoryDaily) =>
      transaction(() => {
        if(!validLeaseTime(now,leaseMs))return undefined;
        db.prepare(
          `UPDATE import_jobs SET status = 'failed', failure_reason = 'Summary writing stopped responding too many times.', attempt_token = NULL, lease_expires_at = NULL
           WHERE kind = 'summary' AND ${claimable('import_jobs')} AND status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts`,
        ).run(now);
        const importDue = db
          .prepare(
            `SELECT 1 FROM import_jobs WHERE kind = 'import' AND ${claimable('import_jobs')} AND ((status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_expires_at <= ?)) LIMIT 1`,
          )
          .get(now, now);
        // Retained invalid queued/expired views are not runnable work. But
        // an already running lease may still be doing physical work until
        // its original deadline, even when its authority is no longer valid.
        const viewDue = db.prepare(
          `SELECT 1 FROM import_jobs WHERE kind = 'view' AND
           ((status = 'running' AND lease_expires_at > ?) OR (${claimable('import_jobs')} AND
            ((status = 'queued' AND run_after <= ?) OR (status = 'running' AND attempts < max_attempts)))) LIMIT 1`,
        ).get(now, now);
        if (importDue || indexDue(now) || viewDue) return undefined;
        const dayStart = Date.parse(`${utcDay(now)}T00:00:00Z`);
        const started = db.prepare("SELECT COUNT(*) AS total FROM import_jobs WHERE repository_id = ? AND kind = 'summary' AND claimed_at >= ?");
        const underCap = (repositoryId: number) => perRepositoryDaily <= 0 || Number(started.get(repositoryId, dayStart)?.total) < perRepositoryDaily;
        const expired = db.prepare(`SELECT id FROM import_jobs WHERE kind='summary' AND ${claimable('import_jobs')} AND status='running' AND lease_expires_at<=? ORDER BY id LIMIT 1`).get(now);
        let next = expired ? Number(expired.id) : undefined;
        if (next === undefined) {
          const waiting = db
            .prepare(
              `SELECT j.id, j.repository_id FROM import_jobs j
               JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
               WHERE j.kind = 'summary' AND ${claimable('j')} AND j.status = 'queued' AND j.run_after <= ?
               ORDER BY m.merged_at DESC, m.number DESC, j.id`,
            )
            .all(now);
          next = waiting.find((row) => underCap(Number(row.repository_id)))?.id as number | undefined;
          if (next === undefined) return undefined;
        }
        const row = db
          .prepare(
            `SELECT j.*, r.branch repository_branch,r.owner, r.name, r.artifact_key, r.upstream_id FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
             JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number WHERE j.id = ?`,
          )
          .get(next);
        if (!row) {
          db.prepare("UPDATE import_jobs SET status = 'failed', failure_reason = 'The merge is no longer stored.' WHERE id = ?").run(next);
          return undefined;
        }
        if(namespaceEnforced&&!hasCurrentIndex(Number(row.repository_id),Number(row.merge_number))){
          db.prepare("UPDATE import_jobs SET status='failed',attempt_token=NULL,lease_expires_at=NULL,failure_reason='A fresh verified index is required.' WHERE id=?").run(next);
          return undefined;
        }
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ? WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        return Object.freeze({
          kind:'summary',claimedAt:now,trackedBranch:typeof row.repository_branch==='string'?row.repository_branch:null,
          id: Number(row.id),
          repositoryId: Number(row.repository_id),
          ...jobArtifact(row),
          owner: String(row.owner),
          name: String(row.name),
          number: Number(row.merge_number),
          attempt: Number(row.attempts) + 1,
          maxAttempts: Number(row.max_attempts),
          token,
        });
      }),

    enqueueViewJobs: (repositoryId, now) =>
      transaction(() => insertViewJobs(repositoryId, now)),

    claimViewJob: (now, leaseMs) =>
      transaction(() => {
        if(!validLeaseTime(now,leaseMs))return undefined;
        db.prepare(
          `UPDATE import_jobs SET status = 'failed', failure_reason = 'View precompute stopped responding too many times.', attempt_token = NULL, lease_expires_at = NULL
           WHERE kind = 'view' AND ${claimable('import_jobs')} AND status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts`,
        ).run(now);
        const importDue = db
          .prepare(
            `SELECT 1 FROM import_jobs WHERE kind = 'import' AND ${claimable('import_jobs')} AND ((status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_expires_at <= ?)) LIMIT 1`,
          )
          .get(now, now);
        if (importDue || indexDue(now)) return undefined;
        // Only one physical view lease at a time. A retained invalid
        // generation (including an old artifact epoch) still occupies the
        // slot until its original deadline; it never becomes runnable again.
        const running = db.prepare("SELECT 1 FROM import_jobs WHERE kind='view' AND status='running' AND lease_expires_at>? LIMIT 1").get(now);
        if (running) return undefined;
        const expired = db.prepare(`SELECT id FROM import_jobs WHERE kind='view' AND ${claimable('import_jobs')} AND status='running' AND lease_expires_at<=? ORDER BY id LIMIT 1`).get(now);
        let next = expired ? Number(expired.id) : undefined;
        if (next === undefined) {
          const waiting = db
            .prepare(
              `SELECT j.id FROM import_jobs j
               JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
               WHERE j.kind = 'view' AND ${claimable('j')} AND j.status = 'queued' AND j.run_after <= ?
               ORDER BY m.merged_at DESC, m.number DESC, j.id`,
            )
            .all(now);
          next = waiting[0]?.id as number | undefined;
          if (next === undefined) return undefined;
        }
        const row = db
          .prepare(
            `SELECT j.*, r.branch repository_branch,r.owner, r.name, r.artifact_key, r.upstream_id, m.before, m.landed FROM import_jobs j
             JOIN repositories r ON r.id = j.repository_id
             JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
             WHERE j.id = ?`,
          )
          .get(next);
        if (!row) {
          db.prepare("UPDATE import_jobs SET status = 'failed', failure_reason = 'The merge is no longer stored.' WHERE id = ?").run(next);
          return undefined;
        }
        if(namespaceEnforced&&!hasCurrentIndex(Number(row.repository_id),Number(row.merge_number))){
          db.prepare("UPDATE import_jobs SET status='failed',attempt_token=NULL,lease_expires_at=NULL,failure_reason='A fresh verified index is required.' WHERE id=?").run(next);
          return undefined;
        }
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ? WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        return Object.freeze({
          kind:'view',claimedAt:now,trackedBranch:typeof row.repository_branch==='string'?row.repository_branch:null,
          id: Number(row.id),
          repositoryId: Number(row.repository_id),
          ...jobArtifact(row),
          owner: String(row.owner),
          name: String(row.name),
          number: Number(row.merge_number),
          before: String(row.before),
          landed: String(row.landed),
          attempt: Number(row.attempts) + 1,
          maxAttempts: Number(row.max_attempts),
          token,
        });
      }),

    queueCounts: (now) => {
      const counts = (kind: 'index' | 'embed'): QueueCounts => {
        const row = db
          .prepare(
            `SELECT SUM(status = 'queued') AS queued,
               SUM((status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_expires_at <= ?)) AS due,
               (SELECT COUNT(*) FROM import_jobs physical WHERE physical.kind=? AND physical.status='running' AND physical.lease_expires_at>?) AS running,
               MIN(CASE WHEN status = 'queued' AND run_after <= ? THEN run_after END) AS oldest
             FROM import_jobs WHERE kind=? AND status IN ('queued','running') AND ${claimable('import_jobs')}`,
          )
          .get(now,now,kind,now,now,kind);
        // One statement/snapshot: an invalid old lease may still have physical
        // work alive. Count it as running until expiry, never as runnable backlog.
        return {
          queued: Number(row?.queued ?? 0),
          due: Number(row?.due ?? 0),
          running: Number(row?.running ?? 0),
          oldestWaitMs: row?.oldest === null || row?.oldest === undefined ? 0 : Math.max(0, now - Number(row.oldest)),
        };
      };
      return { index: counts('index'), embed: counts('embed') };
    },

    embedTokensToday: (now = Date.now()) => Number(db.prepare('SELECT tokens FROM embed_usage WHERE day = ?').get(utcDay(now))?.tokens ?? 0),

    addEmbedTokens: (tokens, now = Date.now()) => {
      db.prepare('INSERT INTO embed_usage (day, tokens) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET tokens = tokens + excluded.tokens').run(
        utcDay(now),
        Math.max(0, Math.round(tokens)),
      );
    },

    jobState: (jobId) => {
      const row = db.prepare('SELECT status, attempts, failure_reason FROM import_jobs WHERE id = ?').get(jobId);
      if (!row) return undefined;
      return {
        status: row.status as JobState['status'],
        attempts: Number(row.attempts),
        ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
      };
    },

    setDefaultBranch: (job,defaultBranch,clock) =>
      transaction(()=>{
        if(namespaceEnforced||job.kind!=='import'||job.artifactKey!==undefined||job.upstreamId!==undefined||
          job.branch!==''||!isLiteralBranch(defaultBranch)||!ownsJob(job,clock))return false;
        const r=db.prepare("UPDATE repositories SET default_branch=?,branch=? WHERE id=? AND artifact_key IS NULL AND identity_blocked=0 AND COALESCE(branch,'')=''")
          .run(defaultBranch,defaultBranch,job.repositoryId);
        if(r.changes!==1)return false;
        const args=leaseArgs(job,clock);
        if(!args||db.prepare("UPDATE import_jobs SET branch=? WHERE branch='' AND "+owned).run(defaultBranch,...args).changes!==1)throw conflict();
        return true;
      }),

    touchRepository: (owner, name, now, artifactKey, memberScope) => {
      // Access recency is useful housekeeping, never a prerequisite for showing
      // an already authorized cached source/map/result during low disk.
      try {
        assertStorageCapacity('database',storageMetadataBytes,storageMetadataInodes);
        // A strict read may race both address and membership replacement.
        // Condition housekeeping on the exact captured generation in the
        // update itself; a previous SELECT cannot guarantee write ownership.
        if(memberScope!==undefined){
          const member=memberScope.member;
          if(!memberScope.visitorId||!member||artifactKey===undefined||artifactKey!==member.artifactKey||
            owner!==member.owner||name!==member.name||!Number.isSafeInteger(member.repositoryId)||
            !Number.isSafeInteger(member.upstreamId)||!Number.isSafeInteger(member.membershipEpoch))return;
          db.prepare(`UPDATE repositories SET last_used_at=? WHERE owner=? AND name=? AND artifact_key=? AND identity_blocked=0
            AND id=? AND upstream_id=? AND EXISTS(
              SELECT 1 FROM visitor_saved_repository_addresses s
              JOIN collection_entries c ON c.repository_id=s.repository_id AND c.visitor_id=s.visitor_id
              WHERE s.repository_id=repositories.id AND s.visitor_id=? AND s.epoch=?
                AND s.owner=repositories.owner COLLATE NOCASE AND s.name=repositories.name COLLATE NOCASE
                AND s.artifact_key=repositories.artifact_key
            ) AND NOT EXISTS(SELECT 1 FROM retired_repository_addresses a WHERE a.repository_id=repositories.id)`)
            .run(now,owner,name,artifactKey,member.repositoryId,member.upstreamId,memberScope.visitorId,member.membershipEpoch);
        }else if(artifactKey!==undefined)db.prepare('UPDATE repositories SET last_used_at=? WHERE owner=? AND name=? AND artifact_key=? AND identity_blocked=0')
          .run(now,owner,name,artifactKey);
        else db.prepare('UPDATE repositories SET last_used_at = ? WHERE owner = ? AND name = ?').run(now, owner, name);
      } catch(error) {
        const full=error instanceof Error&&'code' in error&&(error.code==='SQLITE_FULL'||
          (error.code==='ERR_SQLITE_ERROR'&&'errcode' in error&&typeof error.errcode==='number'&&(error.errcode&0xff)===13));
        if(!(error instanceof StorageCapacityError)&&!full)throw error;
      }
    },

    evictionCandidate: (exclude) => {
      const row = db
        .prepare(
          `SELECT owner, name, artifact_key FROM repositories r
           WHERE r.identity_blocked=0 AND NOT (owner = ? AND name = ?)
             AND NOT EXISTS (
               SELECT 1 FROM import_jobs j WHERE j.repository_id = r.id AND ${evictionProtectedJob}
             )
           ORDER BY COALESCE(last_used_at, 0), id LIMIT 1`,
        )
        .get(exclude?.owner ?? '', exclude?.name ?? '', Date.now());
      return row ? { owner: String(row.owner), name: String(row.name), ...(row.artifact_key!=null && {artifactKey:String(row.artifact_key)}) } : undefined;
    },

    removeRepository: (owner, name, expectedArtifactKey) => removeCatalogRepository(owner,name,expectedArtifactKey,false),
    evictRepository: (owner, name, expectedArtifactKey) => removeCatalogRepository(owner,name,expectedArtifactKey,true),

    setRepositoryStatus: (repositoryId, status, reason) => {
      db.prepare('UPDATE repositories SET status = ?, failure_reason = ? WHERE id = ?').run(status, reason ?? null, repositoryId);
    },

    settledHistoryReason: (repositoryId, number) => {
      const row = db.prepare(`SELECT r.failure_reason FROM repositories r
        JOIN merges m ON m.repository_id = r.id AND m.number = ? AND m.history_listed = 1
        WHERE r.id = ? AND r.status IN ('failed', 'partial') AND m.status IN ('ready', 'partial')
          AND NOT EXISTS (SELECT 1 FROM import_jobs j WHERE j.repository_id = r.id AND j.kind = 'import'
            AND j.merge_number IS NULL AND j.status IN ('queued', 'running'))
          AND NOT EXISTS (SELECT 1 FROM merges w WHERE w.repository_id = r.id AND w.history_listed = 1
            AND w.status IN ('queued', 'importing'))`).get(number, repositoryId);
      return typeof row?.failure_reason === 'string' ? row.failure_reason : undefined;
    },

    mergeStatuses: (repositoryId, historyOnly = false) =>
      new Map(
        db
          .prepare(`SELECT number, status FROM merges WHERE repository_id = ?${historyOnly ? ' AND history_listed = 1' : ''}`)
          .all(repositoryId)
          .map((row) => [Number(row.number), row.status as ImportStatus]),
      ),

    importCursor: (repositoryId, branch) => {
      const row = db.prepare('SELECT * FROM import_cursors WHERE repository_id = ? AND branch = ?').get(repositoryId, branch);
      if (!row) return undefined;
      const at = (mergedAt: unknown, number: unknown) =>
        mergedAt === null || number === null ? undefined : { mergedAt: String(mergedAt), number: Number(number) };
      const oldest = at(row.oldest_merged_at, row.oldest_number);
      const newest = at(row.newest_merged_at, row.newest_number);
      return { ...(oldest ? { oldest } : {}), ...(newest ? { newest } : {}), exhausted: row.exhausted === 1 };
    },

    saveImportCursor: (repositoryId, branch, cursor) => scopedTransaction(()=>{
      assertRepositoryFence();
      const repository=db.prepare('SELECT branch,artifact_key,identity_blocked FROM repositories WHERE id=?').get(repositoryId);
      if(repository&&repository.artifact_key!==null&&
        (repository.identity_blocked!==0||!isLiteralBranch(branch)||repository.branch!==branch))throw conflict();
      db.prepare(
        `INSERT INTO import_cursors (repository_id, branch, oldest_merged_at, oldest_number, newest_merged_at, newest_number, exhausted)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, branch) DO UPDATE SET
           oldest_merged_at = excluded.oldest_merged_at, oldest_number = excluded.oldest_number,
           newest_merged_at = excluded.newest_merged_at, newest_number = excluded.newest_number, exhausted = excluded.exhausted`,
      ).run(
        repositoryId,
        branch,
        cursor.oldest?.mergedAt ?? null,
        cursor.oldest?.number ?? null,
        cursor.newest?.mergedAt ?? null,
        cursor.newest?.number ?? null,
        cursor.exhausted ? 1 : 0,
      );
      assertRepositoryFence();
    }),

    earliestUnfinished: (repositoryId) => {
      const row = db
        .prepare(
          "SELECT MIN(merged_at) AS at FROM merges WHERE repository_id = ? AND history_listed = 1 AND merged_at IS NOT NULL AND status NOT IN ('ready', 'partial')",
        )
        .get(repositoryId);
      return row?.at ? String(row.at) : undefined;
    },

    setBrowsable: (repositoryId, headRevision) => {
      db.prepare("UPDATE repositories SET head_revision = ?, status = 'browsable', failure_reason = NULL WHERE id = ?").run(headRevision, repositoryId);
    },

    hasHead: (repositoryId) => Boolean(db.prepare('SELECT 1 FROM repositories WHERE id = ? AND head_revision IS NOT NULL').get(repositoryId)),

    setGitBytes: (repositoryId, bytes) => {
      db.prepare('UPDATE repositories SET git_bytes = ? WHERE id = ?').run(Math.max(0, Math.round(bytes)), repositoryId);
    },

    gitBytes: () => Number(db.prepare('SELECT COALESCE(SUM(git_bytes), 0) AS total FROM repositories').get()?.total ?? 0),

    repositoryGitBytes: (owner, name) =>
      Number(db.prepare('SELECT COALESCE(git_bytes, 0) AS bytes FROM repositories WHERE owner = ? AND name = ?').get(owner, name)?.bytes ?? 0),

    unmeasuredRepositories: () =>
      db
        .prepare('SELECT r.id,COALESCE(a.owner,r.owner) owner,COALESCE(a.name,r.name) name,r.artifact_key FROM repositories r LEFT JOIN retired_repository_addresses a ON a.repository_id=r.id WHERE r.git_bytes IS NULL AND (r.identity_blocked=0 OR a.repository_id IS NOT NULL) ORDER BY r.id')
        .all()
        .map((row) => ({ id: Number(row.id), owner: String(row.owner), name: String(row.name), ...(row.artifact_key!=null && {artifactKey:String(row.artifact_key)}) })),

    importTarget: (repositoryId, number) => {
      const row = db.prepare('SELECT merged_at, title, author FROM merges WHERE repository_id = ? AND number = ?').get(repositoryId, number);
      return row && row.merged_at ? { number, mergedAt: String(row.merged_at), ...(row.title ? { title: String(row.title) } : {}), ...(row.author ? { author: String(row.author) } : {}) } : undefined;
    },
    setTargetImportState: (repositoryId, number, status, reason) => {
      db.prepare("UPDATE merges SET status = ?, reason = ? WHERE repository_id = ? AND number = ? AND status NOT IN ('ready','partial')").run(status, reason, repositoryId, number);
    },

    includeInHistory: (repositoryId, numbers) => {
      if (numbers.length) db.prepare("UPDATE merges SET history_listed = 1 WHERE repository_id = ? AND history_listed = 0 AND number IN (SELECT value FROM json_each(?))").run(repositoryId, JSON.stringify(numbers));
    },
    saveMerge: (repositoryId, merge, historyListed = true) => {
      db.prepare(
        `INSERT INTO merges (repository_id, number, url, before, landed, basis, merged_at, status, reason, label, title, author, history_listed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, number) DO UPDATE SET
           url = excluded.url, before = excluded.before, landed = excluded.landed, basis = excluded.basis,
           merged_at = excluded.merged_at, status = excluded.status, reason = excluded.reason, label = excluded.label,
           title = COALESCE(excluded.title, merges.title), author = COALESCE(excluded.author, merges.author)
         WHERE merges.status NOT IN ('ready', 'partial')`,
      ).run(
        repositoryId,
        merge.number,
        merge.url,
        merge.before,
        merge.landed,
        merge.basis ?? null,
        merge.mergedAt ?? null,
        merge.status ?? 'ready',
        merge.reason ?? null,
        merge.label ?? null,
        merge.title ?? null,
        merge.author ?? null,
        historyListed ? 1 : 0,
      );
    },
  };
  return store;
}

export function isStoreBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_SQLITE_ERROR') return false;
  if (!('errcode' in error) || typeof error.errcode !== 'number') return false;
  // SQLite puts the primary result code in the low byte, including for extended BUSY and LOCKED codes.
  const code = error.errcode & 0xff;
  return code === 5 || code === 6;
}

/** Tries to return a job while its lease is still valid after SQLite contention. */
export async function releaseLockedJob(store: Store, job: JobLease, runAfter: number, leaseMs: number, clock:()=>number=Date.now): Promise<boolean> {
  const deadline = performance.now() + leaseMs;
  do {
    try {
      return store.releaseJob(job,runAfter,clock);
    } catch (error) {
      if (!isStoreBusy(error)) throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(remaining, 500));
  } while (performance.now() < deadline);
  return false;
}

function supportedSchemaVersion(db: DatabaseSync): number {
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version > migrations.length) {
    throw new Error('Unsupported database schema version; use a compatible release or a verified backup.');
  }
  return version;
}

function migrate(db: DatabaseSync, verifiedRuntime: boolean): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    // A peer may have migrated while this handle waited for the writer lock.
    // Check under the same lock used to change the schema and namespace.
    for (let version = supportedSchemaVersion(db); version < migrations.length; version += 1) {
      db.exec(migrations[version]);
      db.exec('PRAGMA user_version = ' + (version + 1));
    }
    const marker = db.prepare('SELECT format,enforced FROM repository_namespace_settings WHERE id=1').get();
    if (marker?.format !== 'virtual-v24') {
      throw new Error('Unsupported repository namespace format; use a verified compatible database.');
    }
    if (verifiedRuntime && marker.enforced !== 1) {
      db.prepare('UPDATE repository_namespace_settings SET enforced=1 WHERE id=1').run();
    }
    db.exec('COMMIT');
    return verifiedRuntime || marker.enforced === 1;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function seedCatalog(db: DatabaseSync, catalog: RepositoryRecord[]) {
  const insertRepository = db.prepare(
    'INSERT OR IGNORE INTO repositories (owner, name, default_branch, status) VALUES (?, ?, ?, ?)',
  );
  const findId = db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ?');
  const insertMerge = db.prepare(
    'INSERT OR IGNORE INTO merges (repository_id, number, url, before, landed, basis, merged_at, title, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const repository of catalog) {
      insertRepository.run(repository.owner, repository.name, repository.defaultBranch, repository.status ?? 'active');
      const id = findId.get(repository.owner, repository.name)?.id as number;
      for (const merge of repository.merges) {
        insertMerge.run(id, merge.number, merge.url, merge.before, merge.landed, merge.basis ?? 'merge-commit', merge.mergedAt ?? null, merge.title ?? null, merge.author ?? null);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const schemaVersion = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare('PRAGMA user_version').get()?.user_version);
  } finally {
    db.close();
  }
};
