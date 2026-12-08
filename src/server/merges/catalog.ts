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

export const importStatuses = ['queued', 'importing', 'ready', 'partial', 'failed'] as const;
export type ImportStatus = (typeof importStatuses)[number];

export const mergeBases = ['merge-commit', 'squash', 'rebase', 'submitted-patch'] as const;
export type MergeBasis = (typeof mergeBases)[number];

export interface RepositoryRecord {
  owner: string;
  name: string;
  defaultBranch: string;
  /** `active` marks built-in data and counts as ready. */
  status?: string;
  /** Tracked branch when it differs from the default branch. */
  branch?: string;
  failureReason?: string;
  /** True while older merged pull requests remain to be imported for the tracked branch. */
  olderAvailable?: boolean;
  merges: MergeRecord[];
}

export const repositoryId = (repository: Pick<RepositoryRecord, 'owner' | 'name'>) =>
  `${repository.owner}/${repository.name}`;

export const defaultCatalog: RepositoryRecord[] = [
  {
    owner: 'RocketChat',
    name: 'Rocket.Chat',
    defaultBranch: 'develop',
    merges: [
      {
        number: 40991,
        url: 'https://github.com/RocketChat/Rocket.Chat/pull/40991',
        before: '73e12e1707baea845395e0582892f65456598672',
        landed: '096b993ac674a676a7a6d169f45d5c157f1872db',
        basis: 'squash',
        mergedAt: '2026-06-19T13:02:58Z',
      },
      {
        number: 43647,
        url: 'https://github.com/RocketChat/Rocket.Chat/pull/43647',
        before: '16ddde914dd9bc6680f8877117e4b517408174b0',
        landed: '370295b5a1d4c81b56505c5c8136f6624eecb6f6',
        basis: 'merge-commit',
      },
    ],
  },
  {
    owner: 'cli',
    name: 'cli',
    defaultBranch: 'trunk',
    merges: [
      {
        number: 15238,
        url: 'https://github.com/cli/cli/pull/15238',
        before: '0ad2a63ac09cdab3dca1c2bd36fc4f3c09767940',
        landed: '5f8ac9e06ca509c0f71babc294e1f9b243e800c5',
        basis: 'merge-commit',
      },
    ],
  },
];

/** Read access to repositories and their merges; backed by memory or SQLite. */
export interface CatalogSource {
  repositories(): RepositoryRecord[];
  /** Notes that a repository was read, so unused ones can be evicted first. */
  touchRepository?(owner: string, name: string, now: number): void;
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
