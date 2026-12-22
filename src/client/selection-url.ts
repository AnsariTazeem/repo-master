import { parseWorkspacePath } from '../server/repositories/workspace-route.ts';
import type { Selection } from './store.ts';

type Address = { kind: 'workspace'; selection: Selection } | { kind: 'invalid' };
const invalid = { kind: 'invalid' } as const;
const home: Address = { kind: 'workspace', selection: {} };

/** Decode form values exactly once. An ambiguous or malformed field never becomes a different target. */
function fields(search: string) {
  const values = new Map<string, string | undefined>();
  const decode = (raw: string) => decodeURIComponent(raw.replace(/\+/g, ' '));
  for (const field of search.split('&')) {
    const equal = field.indexOf('=');
    let key: string;
    try {
      key = decode(equal < 0 ? field : field.slice(0, equal));
    } catch { continue; }
    if (!['repository', 'merge', 'report', 'path', 'file'].includes(key)) continue;
    try {
      values.set(key, values.has(key) ? undefined : decode(equal < 0 ? '' : field.slice(equal + 1)));
    } catch { values.set(key, undefined); }
  }
  return values;
}

function repositoryPath(repository: string | undefined) {
  if (!repository) return undefined;
  const pathname = '/r/' + repository;
  const parsed = parseWorkspacePath(pathname);
  return parsed?.repository === repository && !parsed.merge ? pathname : undefined;
}

/** A selected file is a repository-relative Git tree path, not a URL or an OS path. */
function selectedFile(value?: string) {
  if (!value || value.length > 4096 || /[\u0000-\u001f\u007f\\]/.test(value) || /^[a-z]:\//i.test(value)) return undefined;
  return value.split('/').every((part) => part && part !== '.' && part !== '..') ? value : undefined;
}

// Read the raw path: URL construction would resolve dot-segments before our route validator saw them.
export function parseWorkspaceAddress(address: string): Address {
  const [resource] = address.split('#', 1);
  const index = resource.indexOf('?');
  const pathname = (index < 0 ? resource : resource.slice(0, index)) || '/';
  const query = fields(index < 0 ? '' : resource.slice(index + 1));
  if (pathname !== '/' && pathname !== '/index.html') {
    const route = parseWorkspacePath(pathname);
    if (!route) return invalid;
    return { kind: 'workspace', selection: route.merge ? { ...route, path: selectedFile(query.get('file')) } : route };
  }

  // Only the root route accepts the old query format. A clean path always identifies its own repository and PR.
  if (!query.has('repository')) return query.has('merge') || query.has('report') || query.has('path') ? invalid : home;
  const repository = query.get('repository');
  const base = repositoryPath(repository);
  if (!base) return invalid;
  if (!query.has('merge')) return { kind: 'workspace', selection: { repository } };
  const number = query.get('merge');
  const tab = query.get('report');
  const route = parseWorkspacePath(base + '/pull/' + number);
  // The legacy number must be one segment, not another route supplied through a query.
  if (!route?.merge || String(route.merge) !== number) return invalid;
  return { kind: 'workspace', selection: { ...route, report: tab === 'impact' || tab === 'diff' ? tab : 'overview', path: selectedFile(query.get('path')) } };
}

/** Accepts the same-origin pathname plus search (or an old root query string). No network request is made. */
export function readSelection(address: string): Selection {
  const result = parseWorkspaceAddress(address);
  return result.kind === 'workspace' ? result.selection : {};
}

export const isInvalidWorkspaceAddress = (address: string) => parseWorkspaceAddress(address).kind === 'invalid';

/** Canonical same-origin URL. An Overview has no tab suffix; a file is scoped to one PR. */
export function selectionAddress(selection: Selection): string {
  const base = repositoryPath(selection.repository);
  if (!base) return '/';
  const { merge, report } = selection;
  if (!merge || !Number.isSafeInteger(merge) || merge <= 0) return base;
  const tab = report === 'impact' || report === 'diff' ? '/' + report : '';
  const file = selectedFile(selection.path);
  return base + '/pull/' + merge + tab + (file ? '?' + new URLSearchParams({ file }).toString() : '');
}
