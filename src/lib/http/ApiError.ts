/**
 * Typed API error contract used across the app.
 *
 * Every failure that leaves src/lib/api.ts is an ApiError instance, so
 * services, hooks and UI can pattern-match on `code`/`httpStatus` and the
 * global error mapper can produce a StateShell/toast without guessing.
 */

export type ApiErrorCode =
  | "network"           // request never reached the server (offline, DNS…)
  | "timeout"           // aborted by our own AbortController
  | "canceled"          // aborted by caller (route change, unmount)
  | "unauthorized"      // 401 — token missing/invalid/expired
  | "forbidden"         // 403 — no permission
  | "not_found"         // 404
  | "conflict"          // 409
  | "validation"        // 400 / 422 with field errors
  | "rate_limited"      // 429
  | "server"            // 5xx
  | "parse"             // JSON decode / schema failure
  | "unknown";

export interface ApiFieldError {
  field: string;
  message: string;
  code?: string;
}

export interface ApiErrorPayload {
  code: ApiErrorCode;
  message: string;
  httpStatus?: number;
  requestId?: string;
  field?: string;                       // single-field shortcut
  fieldErrors?: ApiFieldError[];        // structured multi-field
  details?: Record<string, unknown>;    // server-provided extra context
  cause?: unknown;                      // original error (network, parse)
}

export class ApiError extends Error implements ApiErrorPayload {
  readonly code: ApiErrorCode;
  readonly httpStatus?: number;
  readonly requestId?: string;
  readonly field?: string;
  readonly fieldErrors?: ApiFieldError[];
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;

  constructor(payload: ApiErrorPayload) {
    super(payload.message);
    this.name = "ApiError";
    this.code = payload.code;
    this.httpStatus = payload.httpStatus;
    this.requestId = payload.requestId;
    this.field = payload.field;
    this.fieldErrors = payload.fieldErrors;
    this.details = payload.details;
    this.cause = payload.cause;
  }

  /** True when the error is safe to retry (idempotent + transient). */
  get isTransient(): boolean {
    return (
      this.code === "network" ||
      this.code === "timeout" ||
      this.code === "rate_limited" ||
      (this.code === "server" && (this.httpStatus ?? 0) >= 500)
    );
  }

  static from(err: unknown, fallback: Partial<ApiErrorPayload> = {}): ApiError {
    if (err instanceof ApiError) return err;
    if (err instanceof Error) {
      return new ApiError({
        code: fallback.code ?? "unknown",
        message: err.message,
        cause: err,
        ...fallback,
      });
    }
    return new ApiError({
      code: fallback.code ?? "unknown",
      message: fallback.message ?? "Erro desconhecido",
      cause: err,
      ...fallback,
    });
  }
}

/** Best-effort HTTP status → ApiErrorCode. */
export function codeFromStatus(status: number): ApiErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "unknown";
}
