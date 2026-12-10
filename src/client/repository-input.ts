import { parseRepositoryUrl } from '../server/repositories/repository-url.ts';

export type RepositoryInput = { ok: true; url: string; id: string } | { ok: false; message: string };

const shorthand = /^([^/\s:]+)\/([^/\s:]+)$/;
const hostPrefix = /^(?:https?:\/\/)?(?:www\.)?github\.com\//i;

/**
 * Accepts `owner/name` or a GitHub URL (with or without the scheme, a `.git` suffix, a trailing path, query or
 * fragment) and checks it with the same parser the server uses.
 */
export function parseRepositoryInput(value: string): RepositoryInput {
  const text = value.trim();
  if (!text) return { ok: false, message: 'Enter a repository as owner/name or a GitHub URL.' };
  let path: string;
  if (hostPrefix.test(text)) path = text.replace(hostPrefix, '').replace(/[?#].*$/, '');
  else if (shorthand.test(text.replace(/\/+$/, ''))) path = text.replace(/\/+$/, '');
  else return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/repo.' };
  const [owner, rawName] = path.split('/');
  const name = rawName?.replace(/\.git$/i, '');
  if (!owner || !name) return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/repo.' };
  try {
    const ref = parseRepositoryUrl(`https://github.com/${owner}/${name}`);
    return { ok: true, url: `https://github.com/${ref.owner}/${ref.name}`, id: `${ref.owner}/${ref.name}` };
  } catch {
    return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/repo.' };
  }
}
