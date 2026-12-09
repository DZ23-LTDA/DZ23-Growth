import { DEFAULT_ADMIN_MASTER_HOST } from "./admin-host";

/**
 * Runtime configuration for the DZ23 frontend.
 *
 * Drives which data provider services use at runtime and shared
 * cross-cutting flags (logs, cache, API base URL).
 *
 * SINGLE SOURCE OF TRUTH — do not read `import.meta.env.VITE_*` in feature
 * code. Import from here instead.
 */

export type ApiMode = "mock" | "api";

type RuntimeEnv = {
  readonly PROD?: boolean;
  readonly MODE?: string;
  readonly VITE_API_MODE?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_ENABLE_LOGS?: string;
  readonly VITE_LOGODEV_PUBLISHABLE_KEY?: string;
};

export function resolveApiMode(env: RuntimeEnv): ApiMode {
  if (env.PROD) {
    return "api";
  }

  return normalizeMode(env.VITE_API_MODE);
}

export function resolveApiUrl(env: RuntimeEnv): string {
  const configured = normalizeApiUrl(env.VITE_API_URL);
  if (configured) {
    return configured;
  }

  return resolveApiMode(env) === "api" ? "https://api.dz23.com.br" : "";
}

function normalizeMode(raw: string | undefined): ApiMode {
  const value = (raw ?? "").toLowerCase();
  if (value === "mock" || value === "local") return "mock";
  if (value === "api" || value === "rest" || value === "http") return "api";
  return "api";
}

function normalizeApiUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) {
    return "";
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "";
    }

    return url.toString().replace(/\/$/u, "");
  } catch {
    return "";
  }
}

/** Host público do Admin Master em produção (constante única em ./admin-host, F0-B7). */
export { DEFAULT_ADMIN_MASTER_HOST };

/** Rótulo de hostname: letras, dígitos e hífen, sem hífen nas pontas, até 63 caracteres. */
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * F3-FIX8: hostname PURO (sem esquema, porta, caminho, consulta, âncora, usuário nem espaço), em minúsculas e com
 * pelo menos dois rótulos; qualquer outra coisa → `null`.
 */
function pureHostname(raw: string | undefined): string | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value.length === 0 || value.length > 253) return null;
  const labels = value.split(".");
  if (labels.length < 2 || !labels.every((label) => HOSTNAME_LABEL.test(label))) return null;
  return value;
}

/**
 * ADM-SEP: host do Admin Master configurado no build (`VITE_ADMIN_HOST`, no PC
 * `adm.dz23.localhost`), lido na hora da chamada; vazio, ausente ou INVÁLIDO (F3-FIX8: o redirect monta
 * `https://<host>`, então "evil.example/x", "https://…" ou "host:porta" não passam) cai no de produção.
 */
export function configuredAdminMasterHost(
  configured: string | undefined = import.meta.env.VITE_ADMIN_HOST,
): string {
  return pureHostname(configured) ?? DEFAULT_ADMIN_MASTER_HOST;
}

/**
 * Whether `hostname` serves the Admin Master shell. The host comes from
 * `VITE_ADMIN_HOST` (on the local machine `adm.dz23.localhost`) with the same
 * validation as `configuredAdminMasterHost`: missing, blank or invalid falls
 * back to the production host.
 */
export function isAdminMasterHost(
  hostname: string,
  configured: string | undefined = import.meta.env.VITE_ADMIN_HOST,
): boolean {
  return hostname.trim().toLowerCase() === configuredAdminMasterHost(configured);
}

export const API_MODE: ApiMode = resolveApiMode(import.meta.env);

export const USE_MOCKS = API_MODE === "mock";
export const USE_REST_API = API_MODE === "api";

export const ENABLE_CACHE = (import.meta.env.VITE_ENABLE_CACHE ?? "true") !== "false";
export const ENABLE_LOGS =
  (import.meta.env.VITE_ENABLE_LOGS ?? (import.meta.env.DEV && import.meta.env.MODE !== "test" ? "true" : "false")) !== "false";

export const APP_NAME = (import.meta.env.VITE_APP_NAME as string | undefined) ?? "DZ23";
export const API_URL = resolveApiUrl(import.meta.env);
export const AUTH_TENANT_SLUG = (import.meta.env.VITE_AUTH_TENANT_SLUG as string | undefined) ?? "dz23";
export const AUTH_COMPANY_SLUG = (import.meta.env.VITE_AUTH_COMPANY_SLUG as string | undefined) ?? "dz23";
export const LOGODEV_PUBLISHABLE_KEY =
  (import.meta.env.VITE_LOGODEV_PUBLISHABLE_KEY as string | undefined)?.trim()
  || (import.meta.env.PROD ? "pk_C5c0_sXeQCKysu6pJ5Kqog" : "");

/**
 * Whether to load in-memory local fixtures/seeds.
 * This is opt-in through VITE_API_MODE=mock, even in development, so the
 * default developer path exercises the real backend contract.
 */
export const LOAD_DEV_FIXTURES = USE_MOCKS;

export const runtime = {
  API_MODE,
  USE_MOCKS,
  USE_REST_API,
  ENABLE_CACHE,
  ENABLE_LOGS,
  APP_NAME,
  API_URL,
  AUTH_TENANT_SLUG,
  AUTH_COMPANY_SLUG,
  LOGODEV_PUBLISHABLE_KEY,
  LOAD_DEV_FIXTURES,
} as const;
