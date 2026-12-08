/** Spells out a wait such as "50 seconds", "12 minutes" or "1 hour". */
export function formatWait(seconds: number): string {
  const unit = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (seconds < 60) return unit(Math.max(1, Math.ceil(seconds)), 'second');
  if (seconds < 3600) return unit(Math.ceil(seconds / 60), 'minute');
  return unit(Math.ceil(seconds / 3600), 'hour');
}

/** The message shown for a failed request: the server's text, plus the retry time for a 429 answer. */
export function failureMessage(status: number, retryAfter: string | null, error: string | undefined, fallback: string): string {
  const message = error ?? fallback;
  if (status !== 429) return message;
  const seconds = retryAfter && /^\d{1,9}$/.test(retryAfter) ? Number(retryAfter) : undefined;
  return seconds === undefined ? `${message} Try again later.` : `${message} Try again in ${formatWait(seconds)}.`;
}

/** A failed request whose message is written for the person using the page. */
export class RequestFailure extends Error {}
