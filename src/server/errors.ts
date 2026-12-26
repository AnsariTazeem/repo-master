// The error type shared by every module. Services throw it with a code; the HTTP layer maps the code to a status.

export const httpStatusByCode = {
  invalid: 400,
  forbidden: 403,
  'not-found': 404,
  conflict: 409,
  'too-large': 413,
  unprocessable: 422,
  'rate-limited': 429,
  internal: 500,
  'not-implemented': 501,
  'bad-gateway': 502,
  unavailable: 503,
  'storage-full': 507,
} as const;

export type ErrorCode = keyof typeof httpStatusByCode;

export class AppError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }

  /** The HTTP status for this error's code. */
  get status(): number {
    return httpStatusByCode[this.code];
  }
}

/** A temporary failure with a server-selected minimum delay before retrying. */
export class RetryableAppError extends AppError {
  readonly retryAfterSeconds: number;
  constructor(code: 'unavailable' | 'rate-limited' | 'storage-full', message: string, retryAfterSeconds: number) {
    super(code, message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
