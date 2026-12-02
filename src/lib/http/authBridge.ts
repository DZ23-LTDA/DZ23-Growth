/**
 * Auth token & tenant providers for the HTTP layer.
 *
 * The HTTP client (src/lib/api.ts) NEVER imports auth or tenant stores
 * directly — it reads through these small provider hooks, so we can:
 *
 *   - swap the source (context, Zustand, cookie) without touching
 *     api.ts;
 *   - avoid circular deps (api.ts is imported by services, which are used
 *     by contexts that depend on services);
 *   - keep the HTTP layer testable in isolation.
 *
 * `AuthContext` / real auth store calls `setAccessTokenProvider(...)`
 * at bootstrap. Same for tenant and refresh handling.
 */

type TokenGetter = () => string | null | Promise<string | null>;
type TenantGetter = () => string | null;
type RefreshFn = () => Promise<string | null>;
type UnauthorizedHandler = () => void;

let tokenGetter: TokenGetter = () => null;
let tenantGetter: TenantGetter = () => null;
let refreshFn: RefreshFn | null = null;
/** F2-FIX14: resultado da renovação — o token novo, ou o erro (ex.: 429 não é sessão vencida). */
export interface RefreshOutcome {
  token: string | null;
  error?: unknown;
}

let refreshInFlight: Promise<RefreshOutcome> | null = null;
let refreshGeneration = 0;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setAccessTokenProvider(fn: TokenGetter): void {
  tokenGetter = fn;
}

export function setTenantIdProvider(fn: TenantGetter): void {
  tenantGetter = fn;
}

/**
 * Returns a new access token, or null when refresh is unavailable or fails.
 */
export function setRefreshHandler(fn: RefreshFn | null): void {
  refreshFn = fn;
  refreshGeneration += 1;
  refreshInFlight = null;
}

/** Called by the client when a 401 cannot be recovered by refresh. */
export function setOnUnauthorized(fn: UnauthorizedHandler | null): void {
  unauthorizedHandler = fn;
}

export async function getAccessToken(): Promise<string | null> {
  try {
    return await tokenGetter();
  } catch {
    return null;
  }
}

export function getTenantId(): string | null {
  try {
    return tenantGetter();
  } catch {
    return null;
  }
}

export async function tryRefreshAccessToken(): Promise<string | null> {
  return (await tryRefreshAccessTokenOutcome()).token;
}

/** Como `tryRefreshAccessToken`, mas devolve também o erro da renovação (uma renovação por vez). */
export async function tryRefreshAccessTokenOutcome(): Promise<RefreshOutcome> {
  if (!refreshFn) return { token: null };
  if (refreshInFlight) return refreshInFlight;

  const generation = refreshGeneration;
  const handler = refreshFn;
  const request: Promise<RefreshOutcome> = handler()
    .then((token): RefreshOutcome => ({ token }), (error: unknown): RefreshOutcome => ({ token: null, error }))
    .finally(() => {
      if (generation === refreshGeneration && refreshInFlight === request) {
        refreshInFlight = null;
      }
    });
  refreshInFlight = request;
  return request;
}

export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}
