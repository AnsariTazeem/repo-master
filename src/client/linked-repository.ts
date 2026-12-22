import type { Selection } from './store.ts';
import { parseWorkspacePath } from '../server/repositories/workspace-route.ts';

/** Only a canonical public GitHub identity can prefill an import. A route is not consent to import. */
export function linkedRepositoryUrl(linked?: Selection): string | undefined {
  if (!linked?.repository) return;
  if (linked.merge !== undefined && (!Number.isSafeInteger(linked.merge) || linked.merge < 1)) return;
  const identity = parseWorkspacePath(`/r/${linked.repository}`);
  if (!identity || identity.repository !== linked.repository) return;
  const url = `https://github.com/${identity.repository}`;
  return linked.merge === undefined ? url : `${url}/pull/${linked.merge}`;
}

export function isLinkedTarget(linked: Selection | undefined, id: string, pullNumber?: number): boolean {
  return !!linkedRepositoryUrl(linked) && linked?.repository?.toLowerCase() === id.toLowerCase() && linked.merge === pullNumber;
}
