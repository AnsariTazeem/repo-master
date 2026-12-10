import { randomBytes } from 'node:crypto';

export const visitorCookieName = 'repo_master_visitor';
export const visitorCookieMaxAge = 365 * 24 * 60 * 60;

const idPattern = /^[A-Za-z0-9_-]{22}$/;

/** A new anonymous visitor id: 128 random bits as base64url. */
export const newVisitorId = () => randomBytes(16).toString('base64url');

/** True for text shaped like a visitor id; says nothing about whether the server issued it. */
export const isVisitorId = (value: string) => idPattern.test(value);

/** The visitor id carried by a `Cookie` header, if any. */
export function visitorIdFromCookie(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === visitorCookieName) return part.slice(at + 1).trim();
  }
  return undefined;
}

/** The `Set-Cookie` value that stores a visitor id for a year. */
export const visitorCookie = (visitorId: string, secure: boolean) =>
  `${visitorCookieName}=${visitorId}; Max-Age=${visitorCookieMaxAge}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

/** How long a stored visitor may keep an empty collection before it is removed. */
export const emptyVisitorRetentionMs = 30 * 24 * 60 * 60 * 1000;
