/**
 * Enterprise HTTP client for DZ23.
 *
 * Features:
 *   - Typed ApiError (code, httpStatus, requestId, field, details)
 *   - Authorization: Bearer <token> via authBridge (getAccessToken)
 *   - Refresh hook — retries request once on 401 when a refresh handler is registered
 *   - X-Tenant-Id from tenantStorage / authBridge
 *   - X-Request-ID correlation-id per request
 *   - Global timeout via AbortController (configurable per call)
 *   - Controlled retry ONLY for safe/idempotent methods on transient errors
 *   - Never retries POST/PUT/PATCH/DELETE unless caller opts in via
 *     `idempotencyKey` (also injected as `Idempotency-Key` header)
 *   - Global 401 -> SessionExpiredState / 5xx -> ServerErrorState via events
 *     (see errorEvents.ts); 403 on reads is left to each screen, 403 on writes
 *     becomes a toast
 *
 * Services import `api` / `apiRequest` from this file. UI never imports
 * this module directly.
 */

import { runtime } from "@/config/runtime";
import {
  getAccessToken,
  getTenantId,
  notifyUnauthorized,
  tryRefreshAccessTokenOutcome,
} from "@/lib/http/authBridge";
import {
  ApiError,
  codeFromStatus,
  type ApiErrorPayload,
  type ApiFieldError,
} from "@/lib/http/ApiError";
import { askStepUp, stepUpChallengeFrom, stepUpMark, type StepUpChallenge } from "@/lib/http/stepUp";
import { notifySecondFactorBlock } from "@/lib/http/secondFactorBlock";
import { emitGlobalError } from "@/lib/http/errorEvents";
import { logDebug } from "@/lib/logger";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface RequestOptions extends Omit<RequestInit, "body"> {
  /** Query string params (undefined values are dropped). */
  query?: Record<string, string | number | boolean | null | undefined>;
  /** Request body — objects are JSON-encoded automatically. */
  body?: unknown;
  /** Override global timeout (ms). Default 20s. Pass 0 to disable. */
  timeoutMs?: number;
  /** Override retry policy for THIS call. */
  retry?: number | false;
  /** Attach Idempotency-Key; enables retry on non-GET methods. */
  idempotencyKey?: string;
  /** Skip Authorization header (public endpoints). */
  skipAuth?: boolean;
  /** Skip tenant context (identity discovery and other tenant-neutral public endpoints). */
  skipTenant?: boolean;
  /** Skip global error mapping (401/403/5xx events); throw as-is. */
  skipGlobalErrorHandler?: boolean;
  /** Não abre o diálogo de confirmação extra (chamadas feitas por ele mesmo). */
  skipStepUp?: boolean;
  /** Called with the resolved requestId as soon as it is generated. */
  onRequestId?: (id: string) => void;
  /** Return the successful response as a Blob instead of parsing JSON/text. */
  responseType?: "json" | "blob";
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_RETRIES = 2;               // GET only, transient errors
const RETRY_BASE_DELAY_MS = 250;

const SAFE_METHODS = new Set<HttpMethod>(["GET", "HEAD"]);

function isSafeForRetry(method: HttpMethod, idempotencyKey?: string): boolean {
  return SAFE_METHODS.has(method) || !!idempotencyKey;
}

// ---------------------------------------------------------------------------
// URL / headers
// ---------------------------------------------------------------------------

function buildUrl(path: string, query?: RequestOptions["query"]): string {
  const base = runtime.API_URL || "";
  const isAbsolute = /^https?:\/\//i.test(path);
  const origin =
    base ||
    (typeof window !== "undefined" ? window.location.origin : "http://localhost");
  const url = new URL(isAbsolute ? path : `${base}${path}`, origin);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

/** F2-FIX5: o token de acesso só acompanha pedidos para a origem da própria API. */
export function isApiOrigin(url: string): boolean {
  const fallback = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  try {
    const apiOrigin = new URL(runtime.API_URL || fallback, fallback).origin;
    return new URL(url, fallback).origin === apiOrigin;
  } catch {
    return false;
  }
}

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function buildHeaders(
  method: HttpMethod,
  hasBody: boolean,
  opts: RequestOptions,
  requestId: string,
  url: string,
): Promise<Headers> {
  const headers = new Headers(opts.headers as HeadersInit | undefined);

  // F2-G7: com FormData o navegador monta "multipart/form-data; boundary=..." sozinho.
  const isFormData = typeof FormData !== "undefined" && opts.body instanceof FormData;
  if (hasBody && !isFormData && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!headers.has("Accept")) headers.set("Accept", "application/json");

  headers.set("X-Request-ID", requestId);

  const tenant = opts.skipTenant ? null : getTenantId();
  if (tenant && !headers.has("X-Tenant-Id")) {
    headers.set("X-Tenant-Id", tenant);
  }

  if (opts.idempotencyKey && !headers.has("Idempotency-Key")) {
    headers.set("Idempotency-Key", opts.idempotencyKey);
  }

  if (!opts.skipAuth && !headers.has("Authorization") && isApiOrigin(url)) {
    const token = await getAccessToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
  }

  void method; // reserved (e.g. anti-CSRF header on unsafe methods later)
  return headers;
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

async function parseBody(res: Response, requireJson = false): Promise<unknown> {
  if (res.status === 204) return undefined;
  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (!text) return undefined;
  if (isJsonContentType(contentType)) {
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      throw new ApiError({
        code: "parse",
        message: "Resposta inválida do servidor.",
        httpStatus: res.status,
        cause,
      });
    }
  }
  if (requireJson) {
    throw new ApiError({
      code: "parse",
      message: "A API respondeu em formato inesperado.",
      httpStatus: res.status,
      details: { contentType: contentType.split(";", 1)[0]?.trim().toLowerCase() || "missing" },
    });
  }
  return text;
}

function isJsonContentType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

interface ServerErrorShape {
  success?: boolean;
  code?: string;
  message?: string;
  error?: string | {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
  errors?: Array<{ field?: string; message?: string; code?: string }>;
  fieldErrors?: Array<{ field?: string; message?: string; code?: string }>;
  details?: Record<string, unknown>;
  requestId?: string;
}

/** F2-FIX14: segundos do `Retry-After` de um 429 (quem tenta de novo espera isso, com teto). */
function retryAfterDetail(res: Response): { retryAfterSeconds?: number } {
  const value = Number(res.headers.get("Retry-After"));
  return Number.isFinite(value) && value > 0 ? { retryAfterSeconds: value } : {};
}

function normalizeServerError(
  res: Response,
  body: unknown,
  requestId: string,
): ApiErrorPayload {
  const status = res.status;
  const raw = (body ?? {}) as ServerErrorShape;
  const envelopeError = raw.error && typeof raw.error === "object" ? raw.error : undefined;
  const serverCode = envelopeError?.code ?? raw.code;
  const message =
    raw.message ||
    envelopeError?.message ||
    (typeof raw.error === "string" ? raw.error : undefined) ||
    (typeof body === "string" && body) ||
    `Falha na requisição (HTTP ${status}).`;

  const rawFields = raw.fieldErrors ?? raw.errors ?? [];
  const fieldErrors: ApiFieldError[] = Array.isArray(rawFields)
    ? rawFields
        .filter((f) => f && typeof f.field === "string")
        .map((f) => ({
          field: String(f.field),
          message: String(f.message ?? ""),
          code: f.code,
        }))
    : [];

  return {
    code: codeFromStatus(status),
    message,
    httpStatus: status,
    requestId: raw.requestId ?? requestId,
    field: fieldErrors[0]?.field,
    fieldErrors: fieldErrors.length ? fieldErrors : undefined,
    details: {
      ...(raw.details ?? {}),
      ...(envelopeError?.details ?? {}),
      ...(serverCode ? { serverCode } : {}),
      ...(status === 429 ? retryAfterDetail(res) : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Retry
// ---------------------------------------------------------------------------

function computeBackoff(attempt: number, retryAfterHeader?: string | null): number {
  if (retryAfterHeader) {
    const n = Number(retryAfterHeader);
    if (!Number.isNaN(n) && n > 0) return Math.min(n * 1000, 30_000);
  }
  const jitter = Math.random() * 100;
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt + jitter, 8_000);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

// ---------------------------------------------------------------------------
// Core request
// ---------------------------------------------------------------------------

async function performOnce(
  method: HttpMethod,
  url: string,
  opts: RequestOptions,
  requestId: string,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();

  const abortRelay = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) abortRelay();
    else externalSignal.addEventListener("abort", abortRelay, { once: true });
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), timeoutMs)
      : null;

  try {
    const hasBody = opts.body !== undefined && opts.body !== null;
    const headers = await buildHeaders(method, hasBody, opts, requestId, url);
    const body = hasBody
      ? typeof opts.body === "string" || opts.body instanceof FormData
        ? (opts.body as BodyInit)
        : JSON.stringify(opts.body)
      : undefined;

    return await fetch(url, {
      method,
      headers,
      body,
      credentials: opts.credentials ?? "include",
      cache: opts.cache,
      mode: opts.mode,
      redirect: opts.redirect,
      referrer: opts.referrer,
      ...(opts.keepalive ? { keepalive: true } : {}),
      signal: controller.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abortRelay);
  }
}

function classifyFetchError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof DOMException) {
    if (err.name === "TimeoutError") {
      return new ApiError({ code: "timeout", message: "Tempo esgotado.", cause: err });
    }
    if (err.name === "AbortError") {
      return new ApiError({ code: "canceled", message: "Requisição cancelada.", cause: err });
    }
  }
  return new ApiError({
    code: "network",
    message: "Não foi possível completar a requisição à API.",
    cause: err,
  });
}

export async function apiRequest<T = unknown>(
  path: string,
  options: RequestOptions & { method?: HttpMethod } = {},
): Promise<T> {
  const method = (options.method ?? "GET") as HttpMethod;
  const url = buildUrl(path, options.query);
  const requestId = makeRequestId();
  options.onRequestId?.(requestId);

  // Short-circuit in local development when no API base URL is configured:
  // avoids spamming the console with 404s from the dev server for every call.
  if (!runtime.USE_REST_API && !runtime.API_URL) {
    const apiErr = new ApiError({
      code: "network",
      message: "API desabilitada neste ambiente local.",
      requestId,
    });
    if (!options.skipGlobalErrorHandler) {
      // Do NOT emit global error UI for local no-backend short circuits.
    }
    throw apiErr;
  }


  const retriesConfigured =
    options.retry === false
      ? 0
      : typeof options.retry === "number"
        ? options.retry
        : DEFAULT_RETRIES;
  const canRetry = isSafeForRetry(method, options.idempotencyKey);
  const maxRetries = canRetry ? retriesConfigured : 0;

  let attempt = 0;
  let refreshedOnce = false;
  let steppedUp = false;

  while (true) {
    let res: Response;
    const sentAt = stepUpMark();
    try {
      if (runtime.ENABLE_LOGS) {
        logDebug("api", `${method} ${url}`, { requestId, attempt });
      }
      res = await performOnce(method, url, options, requestId, options.signal ?? undefined);
    } catch (err) {
      const apiErr = classifyFetchError(err);
      if (apiErr.code === "canceled") throw apiErr;
      if (attempt < maxRetries && apiErr.isTransient) {
        await delay(computeBackoff(attempt), options.signal ?? undefined);
        attempt += 1;
        continue;
      }
      handleGlobalError(apiErr, options, method);
      throw apiErr;
    }

    // ---- 401: try refresh exactly once, then bail. -----------------------
    if (res.status === 401 && !refreshedOnce && !options.skipAuth) {
      refreshedOnce = true;
      const refresh = await tryRefreshAccessTokenOutcome();
      if (refresh.token) continue; // retry with fresh token
      // F2-FIX14: renovação negada por limite (429) não é sessão vencida — nada de logout: a tela
      // recebe "rate_limited" e a pessoa tenta de novo em instantes, ainda logada.
      if (refresh.error instanceof ApiError && refresh.error.code === "rate_limited") {
        const limited = new ApiError({
          code: "rate_limited",
          message: "Muitas renovações de sessão ao mesmo tempo. Aguarde alguns segundos e tente de novo.",
          httpStatus: 429,
          requestId,
          details: { ...(refresh.error.details ?? {}), during: "auth_refresh" },
        });
        handleGlobalError(limited, options, method);
        throw limited;
      }
      // Renovação que não pôde ser conferida (servidor, rede, tempo) também não é sessão vencida: só 401 ou 403 levam ao login.
      const cause = refresh.error;
      if (cause !== undefined && !(cause instanceof ApiError && (cause.code === "unauthorized" || cause.code === "forbidden"))) {
        const unavailable = new ApiError({
          code: cause instanceof ApiError && (cause.code === "network" || cause.code === "timeout") ? cause.code : "server",
          message: "Não foi possível conferir o seu acesso agora. Tente de novo em instantes.",
          ...(cause instanceof ApiError && cause.httpStatus !== undefined ? { httpStatus: cause.httpStatus } : {}),
          requestId,
          details: { during: "auth_refresh" },
          cause,
        });
        handleGlobalError(unavailable, options, method);
        throw unavailable;
      }
      // fall through to normal error handling
    }

    // ---- Success --------------------------------------------------------
    if (res.ok) {
      if (options.responseType === "blob") return await res.blob() as T;
      const parsed = await parseBody(res, method !== "HEAD");
      return parsed as T;
    }

    // ---- Transient failure: retry (safe methods only) -------------------
    if (
      attempt < maxRetries &&
      (res.status === 429 || res.status >= 500)
    ) {
      await delay(computeBackoff(attempt, res.headers.get("Retry-After")), options.signal ?? undefined);
      attempt += 1;
      continue;
    }

    // ---- Terminal HTTP error -------------------------------------------
    const errorBody = await parseBody(res).catch(() => undefined);
    const apiErr = new ApiError(normalizeServerError(res, errorBody, requestId));

    // ---- Confirmação extra: pergunta, troca o token e repete uma única vez. --
    // O corpo é o mesmo objeto do primeiro envio: nada do que foi preenchido se perde.
    const challenge: StepUpChallenge | undefined = steppedUp || options.skipStepUp || options.skipAuth ? undefined : stepUpChallengeFrom(apiErr, path);
    const answer: Awaited<ReturnType<typeof askStepUp>> = challenge ? await askStepUp(challenge, sentAt) : null;
    if (answer?.outcome === "confirmed") {
      steppedUp = answer.own;
      continue;
    }
    if (answer) {
      throw new ApiError({
        code: "forbidden",
        message: "A ação não foi feita: a confirmação de identidade foi cancelada.",
        httpStatus: 403,
        requestId,
        details: { serverCode: "AUTH_STEP_UP_CANCELLED" },
      });
    }
    notifySecondFactorBlock(apiErr);
    handleGlobalError(apiErr, options, method);
    throw apiErr;
  }
}

function handleGlobalError(err: ApiError, opts: RequestOptions, method: HttpMethod): void {
  if (opts.skipGlobalErrorHandler) return;
  if (err.code === "unauthorized") notifyUnauthorized();
  emitGlobalError(err, { method });
}

// ---------------------------------------------------------------------------
// Public convenience API
// ---------------------------------------------------------------------------

export const api = {
  get: <T = unknown>(path: string, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: "GET" }),
  head: <T = unknown>(path: string, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: "HEAD" }),
  post: <T = unknown>(path: string, body?: unknown, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: "POST", body }),
  put: <T = unknown>(path: string, body?: unknown, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: "PUT", body }),
  patch: <T = unknown>(path: string, body?: unknown, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: "PATCH", body }),
  delete: <T = unknown>(path: string, options?: RequestOptions) =>
    apiRequest<T>(path, { ...options, method: "DELETE" }),
};

// Re-export the typed error surface so services can do:
//   import { ApiError } from "@/lib/api";
export { ApiError } from "@/lib/http/ApiError";
export type { ApiErrorCode, ApiErrorPayload, ApiFieldError } from "@/lib/http/ApiError";
