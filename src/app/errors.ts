/** Failure categories a use case can report; the HTTP router maps them to status codes. */
export type AppErrorCode =
  | 'invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'too_large'
  /** A per-meeting cap is reached (SEC-1). */
  | 'full'
  | 'rate_limited'
  | 'busy';

export const STATUS_BY_CODE: Record<AppErrorCode, number> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  full: 409,
  rate_limited: 429,
  busy: 503,
};

/** An expected, client-reportable failure of a use case. */
export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}
