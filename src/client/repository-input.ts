import { parseRepositoryUrl } from '../server/repositories/repository-url.ts';

export type RepositoryInput = { ok: true; url: string; id: string } | { ok: false; message: string };

const shorthand = /^([^/\s:]+)\/([^/\s:]+)$/;

/** Accepts `owner/name` or a GitHub URL and checks it with the same parser the server uses. */
export function parseRepositoryInput(value: string): RepositoryInput {
  const text = value.trim().replace(/\/+$/, '');
  if (!text) return { ok: false, message: 'Enter a repository as owner/name or a GitHub URL.' };
  let url = text;
  if (shorthand.test(text)) url = `https://github.com/${text}`;
  else if (/^(www\.)?github\.com\//i.test(text)) url = `https://${text.replace(/^www\./i, '')}`;
  else if (/^http:\/\/(www\.)?github\.com\//i.test(text)) url = text.replace(/^http:\/\/(www\.)?/i, 'https://');
  else if (/^https:\/\/www\.github\.com\//i.test(text)) url = text.replace('www.', '');
  try {
    const { owner, name } = parseRepositoryUrl(url);
    return { ok: true, url: `https://github.com/${owner}/${name}`, id: `${owner}/${name}` };
  } catch {
    return { ok: false, message: 'Enter a repository as owner/name or a URL like https://github.com/owner/name.' };
  }
}
