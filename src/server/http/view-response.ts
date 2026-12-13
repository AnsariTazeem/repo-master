import { createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gzipAsync = promisify(gzip);

/** Bodies larger than this are compressed for clients that accept it. */
export const compressAbove = 1024;
export const pinnedCacheControl = 'private, max-age=31536000, immutable';

export interface EncodedBody {
  payload: Buffer;
  etag: string;
  encoding?: 'gzip';
}

/** The body as sent: compressed above the size threshold when the client accepts gzip, with a strong tag per representation. */
export async function encodeBody(json: string, acceptEncoding: string | undefined): Promise<EncodedBody> {
  const raw = Buffer.from(json);
  const tag = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  const accepts = /\bgzip\b(?!\s*;\s*q=0(\.0+)?\s*(,|$))/i.test(acceptEncoding ?? '');
  if (raw.length > compressAbove && accepts) return { payload: await gzipAsync(raw, { level: 4 }), etag: `"${tag}-gzip"`, encoding: 'gzip' };
  return { payload: raw, etag: `"${tag}"` };
}

/** True when the request's If-None-Match names this tag. */
export const matchesTag = (header: string | undefined, etag: string) =>
  !!header && header.split(',').some((candidate) => candidate.trim() === etag);
