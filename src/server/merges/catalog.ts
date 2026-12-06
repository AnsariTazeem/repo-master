export interface MergeRecord {
  number: number;
  url: string;
  before: string;
  landed: string;
}

export interface RepositoryRecord {
  owner: string;
  name: string;
  defaultBranch: string;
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
      },
    ],
  },
];
