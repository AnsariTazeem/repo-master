import { parseRepositoryUrl } from '../server/repositories/repository-url.ts';

export type RepositoryInput = { ok: true; url: string; id: string; pullNumber?: number } | { ok: false; message: string };

const shorthand = /^([^/\s:]+)\/([^/\s:]+)$/;
const hostPrefix = /^(?:https?:\/\/)?(?:www\.)?github\.com\//i;

/**
 * Accepts `owner/name` or a GitHub URL (with or without the scheme, a `.git` suffix, a trailing path, query or
 * fragment) and checks it with the same parser the server uses. Preserve the target of a PR link,
 * including links copied from its Files or Commits tab; never silently open the repo for a malformed PR.
 */
export function parseRepositoryInput(value: string): RepositoryInput {
  const text = value.trim();
  if (!text) return { ok: false, message: 'Enter a repository as owner/name or a GitHub URL.' };
  let path: string;
  if (hostPrefix.test(text)) path = text.replace(hostPrefix, '').replace(/[?#].*$/, '');
  else if (shorthand.test(text.replace(/\/+$/, ''))) path = text.replace(/\/+$/, '');
  else return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/repo.' };
  const [owner, rawName, section, pull] = path.split('/');
  let pullNumber: number | undefined;
  if (section?.toLowerCase() === 'pull') {
    if (!pull || !/^[1-9]\d*$/.test(pull) || !Number.isSafeInteger(Number(pull))) {
      return { ok: false, message: 'Enter a pull request URL with a number, like https://github.com/owner/repo/pull/42.' };
    }
    pullNumber = Number(pull);
  }
  const name = rawName?.replace(/\.git$/i, '');
  if (!owner || !name) return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/repo.' };
  try {
    const ref = parseRepositoryUrl(`https://github.com/${owner}/${name}`);
    return { ok: true, url: `https://github.com/${ref.owner}/${ref.name}`, id: `${ref.owner}/${ref.name}`, ...(pullNumber !== undefined ? { pullNumber } : {}) };
  } catch {
    return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/repo.' };
  }
}
