export interface RateBudgetStatus {
  /** Calls GitHub reported as left in the current window; null before any response was seen. */
  remaining: number | null;
  /** Unix epoch seconds when the window resets; null when unknown. */
  resetAt: number | null;
}

export interface RateBudget {
  /** Notes the rate-limit headers of one GitHub response. */
  record(headers: Pick<Headers, 'get'>): void;
  /** Reserves a call. Returns the reset time (epoch seconds) when the budget is spent and the call must wait, otherwise undefined. */
  acquire(): number | undefined;
  /** Marks a reserved call as finished. */
  release(): void;
  status(): RateBudgetStatus;
}

const count = (value: string | null) => (value !== null && /^\d{1,12}$/.test(value) ? Number(value) : undefined);

/**
 * Tracks the GitHub API budget shared by every request. Calls stop once the reported remaining
 * calls, minus those still in flight, fall to the reserve, and are allowed again after the reset time.
 */
export function createRateBudget({ now = Date.now, reserve = 2 }: { now?: () => number; reserve?: number } = {}): RateBudget {
  let remaining: number | undefined;
  let resetAt: number | undefined;
  let inflight = 0;

  const expired = () => resetAt !== undefined && resetAt * 1000 <= now();

  return {
    record(headers) {
      const left = count(headers.get('x-ratelimit-remaining'));
      const reset = count(headers.get('x-ratelimit-reset'));
      if (left === undefined || reset === undefined) return;
      if (expired() || resetAt === undefined || reset > resetAt) {
        remaining = left;
        resetAt = reset;
      } else if (reset === resetAt) {
        remaining = remaining === undefined ? left : Math.min(remaining, left);
      }
    },
    acquire() {
      if (expired()) {
        remaining = undefined;
        resetAt = undefined;
      }
      if (remaining !== undefined && resetAt !== undefined && remaining - inflight <= reserve) return resetAt;
      inflight += 1;
      return undefined;
    },
    release() {
      inflight = Math.max(0, inflight - 1);
    },
    status() {
      if (expired()) return { remaining: null, resetAt: null };
      return { remaining: remaining ?? null, resetAt: resetAt ?? null };
    },
  };
}
