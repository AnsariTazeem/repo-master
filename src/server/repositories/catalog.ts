export interface MergeRecord {
  number: number;
  url: string;
  before: string;
  landed: string;
  /** How the change landed on the default branch. */
  basis?: MergeBasis;
  /** ISO-8601 time the pull request was merged. */
  mergedAt?: string;
  /** Pull request title. */
  title?: string;
  /** Login of the pull request author. */
  author?: string;
  /** Import progress; records without a status are ready. */
  status?: ImportStatus;
  /** Why the import failed or is incomplete. */
  reason?: string;
  /** Explains a basis that is weaker than a proven landed range. */
  label?: string;
  /** Background indexing of this merge; absent when no indexing job exists for it. */
  index?: MergeIndex;
}

export interface PageQuery {
  cursor?: unknown;
  limit?: unknown;
  q?: unknown;
}

export interface MergePage {
  merges: MergeRecord[];
  /** Pass as `cursor` to read the next page; null on the last page. */
  nextCursor: string | null;
}

export const indexStatuses = ['inventory-ready', 'indexing', 'indexed', 'partial', 'failed'] as const;
export type IndexStatus = (typeof indexStatuses)[number];

export interface MergeIndex {
  status: IndexStatus;
  /** Why indexing failed or is incomplete. */
  reason?: string;
  progress?: { done: number; total: number };
}

/** True while a merge waits for or undergoes background indexing. */
export const isIndexing = (merge: MergeRecord) => merge.index?.status === 'inventory-ready' || merge.index?.status === 'indexing';

export const importStatuses = ['queued', 'importing', 'browsable', 'ready', 'partial', 'failed'] as const;
export type ImportStatus = (typeof importStatuses)[number];

export const mergeBases = ['merge-commit', 'squash', 'rebase', 'submitted-patch'] as const;
export type MergeBasis = (typeof mergeBases)[number];

export interface RepositoryRecord {
  /** Server-only locator. Never emitted in an API response; absent for legacy repositories. */
  readonly artifactKey?: string;
  owner: string;
  name: string;
  defaultBranch: string;
  status?: string;
  /** Tracked branch when it differs from the default branch. */
  branch?: string;
  failureReason?: string;
  /** Tip of the tracked branch once it is fetched; the tree and the map can be read at this revision. */
  headRevision?: string;
  /** Merged pull requests resolved so far out of those listed. */
  mergeProgress?: { done: number; total: number };
  /** True while older merged pull requests remain to be imported for the tracked branch. */
  olderAvailable?: boolean;
  merges: MergeRecord[];
}

/** Header-only projection of exact current collection membership. */
export type RepositorySummaryRecord = Omit<RepositoryRecord, 'merges'>;

/** Shared comparison helpers accept either the exact header or a genuine
 * full-record caller. A supplied history remains typed, but is not required
 * or used by exact comparison analysis; the selected reader returns only a header. */
export type RepositoryComparisonInput = RepositorySummaryRecord & Partial<Pick<RepositoryRecord, 'merges'>>;

export interface RepositorySummaryScope {
  readonly visitorId: string;
  /** The exact member generations already captured by the access gate. The
   * store rechecks these bindings, but does not create or renew public proof. */
  readonly members: readonly {
    readonly owner: string;
    readonly name: string;
    readonly repositoryId: number;
    readonly upstreamId: number;
    readonly artifactKey: string;
    readonly membershipEpoch: number;
  }[];
}

export interface RepositoryMemberScope {
  readonly visitorId: string;
  readonly member: RepositorySummaryScope['members'][number];
}

export interface RepositoryMergeSelection {
  /** Header metadata only: no representation of an incomplete merge list. */
  repository: RepositorySummaryRecord;
  merge: MergeRecord;
}

/** Exact scoped header with the released catalogue's membership of one pin.
 * This is not a visibility grant, a branch authority, or a merge history. */
export interface RepositoryRevisionSelection {
  repository: RepositorySummaryRecord;
  revision?: string;
  catalogued: boolean;
}

/** An exact member's stored history page, not a complete repository catalogue. */
export interface RepositoryHistoryPage {
  repository: RepositorySummaryRecord;
  page: MergePage;
}

export const repositoryId = (repository: Pick<RepositoryRecord, 'owner' | 'name'>) =>
  `${repository.owner}/${repository.name}`;

/** Read access to repositories and their merges; backed by memory or SQLite. */
export interface CatalogSource {
  repositories(): RepositoryRecord[];
  /** Header-only read of originally verified current members; no authorization or writes. */
  repositorySummaries?(scope: RepositorySummaryScope): RepositorySummaryRecord[];
  /** Only the selected merge and its header under the exact original member. */
  memberMerge?(scope: RepositoryMemberScope, number: number): RepositoryMergeSelection | undefined;
  /** One stored history page under the captured member; no upstream or grant renewal. */
  memberHistoryPage?(scope: RepositoryMemberScope, query: PageQuery): RepositoryHistoryPage | undefined;
  /** Head or usable comparison pin of the exact captured current member. */
  memberRevision?(scope: RepositoryMemberScope, revision?: string): RepositoryRevisionSelection | undefined;
  /** True only while a job for this exact requested PR is queued or leased. */
  hasRequestedImport?(owner: string, name: string, number: number): boolean;
  /** Notes that a repository was read, so unused ones can be evicted first. */
  touchRepository?(owner: string, name: string, now: number, artifactKey?:string, memberScope?:RepositoryMemberScope): void;
  /** Place of the repository's waiting import in the job queue, starting at 1. */
  queuePosition?(owner: string, name: string, now: number): number | undefined;
}

export const listRepositories = (source: CatalogSource) => source.repositories();

export const findRepository = (source: CatalogSource, owner: string, name: string) =>
  source.repositories().find((repository) => repository.owner === owner && repository.name === name);

/** Like `findRepository`, and counts the read as a use of the repository. */
export function useRepository(source: CatalogSource, owner: string, name: string) {
  const repository = findRepository(source, owner, name);
  if (repository) source.touchRepository?.(owner, name, Date.now());
  return repository;
}

export const listMerges = (source: CatalogSource, owner: string, name: string) =>
  findRepository(source, owner, name)?.merges ?? [];

export const findMerge = (source: CatalogSource, owner: string, name: string, number: number) =>
  listMerges(source, owner, name).find((merge) => merge.number === number);
