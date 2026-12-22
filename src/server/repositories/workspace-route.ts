import { isRepositoryNamePair } from './repository-url.ts';

export interface WorkspaceRoute {
  repository: string;
  merge?: number;
  report?: 'overview' | 'impact' | 'diff';
}

/** Parses only the workspace pathname; all callers apply the same route and GitHub name rules. */
export function parseWorkspacePath(pathname: string): WorkspaceRoute | undefined {
  if (!pathname.startsWith('/r/') || /[\s%?#]/.test(pathname)) return undefined;
  const parts = pathname.replace(/\/$/, '').split('/');
  const [, , owner, name, pull, number, section] = parts;
  if (!owner || !name || !isRepositoryNamePair(owner, name)) return undefined;
  const repository = `${owner}/${name}`;
  if (parts.length === 4) return { repository };
  if ((parts.length !== 6 && parts.length !== 7) || pull !== 'pull' || !/^[1-9]\d*$/.test(number)) return undefined;
  const merge = Number(number);
  if (!Number.isSafeInteger(merge) || (section !== undefined && section !== 'diff' && section !== 'impact')) return undefined;
  return { repository, merge, report: section ?? 'overview' };
}
