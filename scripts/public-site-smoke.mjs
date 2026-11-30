#!/usr/bin/env node
import { performance } from "node:perf_hooks";

const defaults = {
  appUrl: "https://app.dz23.com.br",
  marketingUrl: "https://www.dz23.com.br",
  apexUrl: "https://dz23.com.br",
  apiUrl: "https://api.dz23.com.br",
  corsOrigins: [
    "https://dz23.com.br",
    "https://www.dz23.com.br",
    "https://app.dz23.com.br",
  ],
  rejectedCorsOrigin: "https://attacker.example",
  invalidLoginOrigin: "https://app.dz23.com.br",
};

const config = {
  appUrl: cleanUrl(process.env.SMOKE_APP_URL ?? defaults.appUrl),
  marketingUrl: cleanUrl(process.env.SMOKE_MARKETING_URL ?? defaults.marketingUrl),
  apexUrl: cleanUrl(process.env.SMOKE_APEX_URL ?? defaults.apexUrl),
  apiUrl: cleanUrl(process.env.SMOKE_API_URL ?? defaults.apiUrl),
  corsOrigins: parseCsv(process.env.SMOKE_CORS_ORIGINS) ?? defaults.corsOrigins,
  rejectedCorsOrigin: process.env.SMOKE_REJECTED_CORS_ORIGIN ?? defaults.rejectedCorsOrigin,
  invalidLoginOrigin: process.env.SMOKE_INVALID_LOGIN_ORIGIN ?? defaults.invalidLoginOrigin,
  timeoutMs: Number(process.env.SMOKE_TIMEOUT_MS ?? 20_000),
  retries: Number(process.env.SMOKE_RETRIES ?? 2),
};

const checks = [
  htmlCheck("marketing root", config.marketingUrl, "no-cache"),
  htmlCheck("marketing privacy route", `${config.marketingUrl}/privacidade`, "no-cache"),
  htmlCheck("marketing account deletion route", `${config.marketingUrl}/excluir-conta`, "no-cache"),
  canonicalRedirectCheck("marketing private route", `${config.marketingUrl}/dashboard/mensagens`, `${config.appUrl}/dashboard/mensagens`),
  htmlCheck("app root", config.appUrl),
  htmlCheck("app checkout route", `${config.appUrl}/checkout?plan=professional&cycle=monthly`),
  htmlCheck("app checkout success route", `${config.appUrl}/checkout/success?plan=professional&cycle=monthly&firstAccess=1`),
  htmlCheck("app first-login route", `${config.appUrl}/onboarding/first-login`),
  canonicalRedirectCheck("apex root", config.apexUrl, `${config.marketingUrl}/`),
  canonicalRedirectCheck("apex private route", `${config.apexUrl}/dashboard/mensagens`, `${config.appUrl}/dashboard/mensagens`),
  cacheControlCheck("service worker", `${config.appUrl}/sw.js`, "no-cache"),
  googleIdentityCspCheck("app Google Identity CSP", `${config.appUrl}/auth/login`),
  apiCheck("api health", `${config.apiUrl}/api/health`),
  apiCheck("api live", `${config.apiUrl}/api/live`),
  apiCheck("api ready", `${config.apiUrl}/api/ready`),
  apiCheck("api version", `${config.apiUrl}/api/version`),
  apiCheck("billing plans", `${config.apiUrl}/api/billing/plans`),
  googleAuthConfigCheck("google auth config", `${config.apiUrl}/api/auth/google/config`),
  unauthenticatedCheck("license status requires auth", `${config.apiUrl}/api/license/status`),
  ...config.corsOrigins.map((origin) => corsPreflightCheck(`cors preflight ${origin}`, `${config.apiUrl}/api/auth/login`, origin)),
  invalidLoginCorsCheck(`cors invalid login ${config.invalidLoginOrigin}`, `${config.apiUrl}/api/auth/login`, config.invalidLoginOrigin),
  rejectedCorsPreflightCheck(
    `cors rejects ${config.rejectedCorsOrigin}`,
    `${config.apiUrl}/api/auth/login`,
    config.rejectedCorsOrigin,
  ),
];

const frontendSecurityHeaders = [
  "strict-transport-security",
  "content-security-policy",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
  "x-frame-options",
];

const apiSecurityHeaders = [
  "strict-transport-security",
  "content-security-policy",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
  "x-frame-options",
];

const startedAt = performance.now();
const results = [];
for (const check of checks) {
  results.push(await runCheck(check));
}

const failed = results.filter((result) => !result.ok);
for (const result of results) {
  const mark = result.ok ? "OK" : "FAIL";
  const status = result.status ? ` HTTP ${result.status}` : "";
  const detail = result.detail ? ` - ${result.detail}` : "";
  console.log(`${mark} ${result.name}${status}${detail}`);
}

const durationMs = Math.round(performance.now() - startedAt);
if (failed.length > 0) {
  console.error(`Public site smoke failed (${failed.length}/${results.length}) in ${durationMs}ms.`);
  process.exit(1);
}

console.log(`Public site smoke passed (${results.length}/${results.length}) in ${durationMs}ms.`);

function cleanUrl(value) {
  return value.replace(/\/$/u, "");
}

function parseCsv(value) {
  if (!value) return undefined;

  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return items.length > 0 ? items : undefined;
}

function htmlCheck(name, url, expectedCacheControl = "no-store") {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status !== 200) return fail(response, name, "expected HTTP 200");
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("text/html")) return fail(response, name, "expected HTML");
      if (!/charset=utf-8/i.test(contentType)) return fail(response, name, "expected UTF-8 HTML response");
      const cacheControl = response.headers.get("cache-control") ?? "";
      if (!cacheControl.toLowerCase().includes(expectedCacheControl)) {
        return fail(response, name, `expected Cache-Control ${expectedCacheControl}`);
      }
      const headersResult = requireHeaders(response, name, frontendSecurityHeaders);
      if (!headersResult.ok) return headersResult;
      const text = await response.text();
      const charsetIndex = text.search(/<meta\s+charset=["']?utf-8["']?\s*\/?\s*>/i);
      if (charsetIndex < 0 || charsetIndex >= 1024) {
        return fail(response, name, "expected UTF-8 meta declaration in the first 1024 characters");
      }
      if (!text.includes("<div id=\"root\"")) return fail(response, name, "expected React root");
      if (!text.includes("/assets/")) return fail(response, name, "expected versioned assets");
      const assetResult = await validateVersionedAssetCache(text, response.url, name);
      if (!assetResult.ok) return assetResult;
      return ok(response, name);
    },
  };
}

function redirectOrHtmlCheck(name, url) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status >= 300 && response.status < 400) return ok(response, name);
      return htmlCheck(name, url).validate(response);
    },
  };
}

function canonicalRedirectCheck(name, url, expectedLocation) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status !== 308) return fail(response, name, "expected permanent HTTP 308 redirect");
      const location = response.headers.get("location") ?? "";
      if (location !== expectedLocation) {
        return fail(response, name, `expected Location ${expectedLocation}`);
      }
      return ok(response, name);
    },
  };
}

function cacheControlCheck(name, url, expectedCacheControl) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status !== 200) return fail(response, name, "expected HTTP 200");
      const cacheControl = response.headers.get("cache-control") ?? "";
      if (!cacheControl.toLowerCase().includes(expectedCacheControl)) {
        return fail(response, name, `expected Cache-Control ${expectedCacheControl}`);
      }
      return ok(response, name);
    },
  };
}

function apiCheck(name, url) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status !== 200) return fail(response, name, "expected HTTP 200");
      const cacheControl = response.headers.get("cache-control") ?? "";
      if (!cacheControl.toLowerCase().includes("no-store")) {
        return fail(response, name, "expected API Cache-Control no-store");
      }
      const headersResult = requireHeaders(response, name, apiSecurityHeaders);
      if (!headersResult.ok) return headersResult;
      const corsOrigin = response.headers.get("access-control-allow-origin") ?? "";
      if (corsOrigin === "*") return fail(response, name, "wildcard CORS is not allowed");
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("application/json")) return fail(response, name, "expected JSON");
      return ok(response, name);
    },
  };
}

function googleIdentityCspCheck(name, url) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status !== 200) return fail(response, name, "expected HTTP 200");
      const policy = response.headers.get("content-security-policy") ?? "";
      for (const directive of [
        "script-src 'self' https://accounts.google.com",
        "frame-src https://accounts.google.com",
        "connect-src 'self' https://api.dz23.com.br https://accounts.google.com",
      ]) {
        if (!policy.includes(directive)) {
          return fail(response, name, `expected CSP directive ${directive}`);
        }
      }
      return ok(response, name);
    },
  };
}

function googleAuthConfigCheck(name, url) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status !== 200) return fail(response, name, "expected HTTP 200");
      const cacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
      if (!cacheControl.includes("no-store")) {
        return fail(response, name, "expected Cache-Control no-store");
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("application/json")) return fail(response, name, "expected JSON");
      const payload = await response.json();
      const data = payload?.data;
      if (data?.enabled !== true) return fail(response, name, "expected Google authentication enabled");
      if (typeof data?.clientId !== "string" || !/^[0-9]+-[a-z0-9-]+\.apps\.googleusercontent\.com$/iu.test(data.clientId)) {
        return fail(response, name, "expected valid public Google OAuth client id");
      }
      if ("clientSecret" in data || "client_secret" in data) {
        return fail(response, name, "Google client secret must not be public");
      }
      return ok(response, name);
    },
  };
}

function unauthenticatedCheck(name, url) {
  return {
    name,
    url,
    validate: async (response) => {
      if (response.status === 401 || response.status === 403) return ok(response, name);
      return fail(response, name, "expected auth rejection");
    },
  };
}

function corsPreflightCheck(name, url, origin) {
  return {
    name,
    url,
    request: {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,authorization",
      },
    },
    validate: async (response) => {
      if (response.status < 200 || response.status >= 300) {
        return fail(response, name, "expected successful preflight");
      }

      const allowedOrigin = response.headers.get("access-control-allow-origin") ?? "";
      if (allowedOrigin !== origin) {
        return fail(response, name, `expected Access-Control-Allow-Origin ${origin}`);
      }

      const allowedCredentials = response.headers.get("access-control-allow-credentials") ?? "";
      if (allowedCredentials.toLowerCase() !== "true") {
        return fail(response, name, "expected credentials-enabled CORS");
      }

      const allowedMethods = response.headers.get("access-control-allow-methods")?.toLowerCase() ?? "";
      if (!allowedMethods.includes("post") || !allowedMethods.includes("options")) {
        return fail(response, name, "expected POST and OPTIONS methods");
      }

      const allowedHeaders = response.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
      for (const headerName of ["content-type", "authorization"]) {
        if (!allowedHeaders.includes(headerName)) {
          return fail(response, name, `expected ${headerName} header`);
        }
      }

      return ok(response, name);
    },
  };
}

function invalidLoginCorsCheck(name, url, origin) {
  return {
    name,
    url,
    request: {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: "invalid-smoke@example.com",
        password: "invalid-password-for-smoke",
      }),
    },
    validate: async (response) => {
      if (response.status !== 401 && response.status !== 429) {
        return fail(response, name, "expected controlled invalid login or rate-limit rejection");
      }

      const allowedOrigin = response.headers.get("access-control-allow-origin") ?? "";
      if (allowedOrigin !== origin) {
        return fail(response, name, `expected Access-Control-Allow-Origin ${origin}`);
      }

      const allowedCredentials = response.headers.get("access-control-allow-credentials") ?? "";
      if (allowedCredentials.toLowerCase() !== "true") {
        return fail(response, name, "expected credentials-enabled CORS");
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("application/json")) {
        return fail(response, name, "expected JSON auth rejection");
      }

      if (response.status === 401) {
        const body = await response.text();
        if (!body.includes("LOGIN_USER_NOT_FOUND") && !body.includes("Invalid login credentials")) {
          return fail(response, name, "expected invalid-login error envelope");
        }
      }

      return ok(response, name);
    },
  };
}

function rejectedCorsPreflightCheck(name, url, origin) {
  return {
    name,
    url,
    request: {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,authorization",
      },
    },
    validate: async (response) => {
      const allowedOrigin = response.headers.get("access-control-allow-origin") ?? "";
      if (allowedOrigin === "*" || allowedOrigin === origin) {
        return fail(response, name, "unexpectedly allowed rejected origin");
      }

      return ok(response, name);
    },
  };
}

async function runCheck(check) {
  let lastResult;

  for (let attempt = 0; attempt <= config.retries; attempt += 1) {
    lastResult = await runCheckAttempt(check);
    if (lastResult.ok || !isRetryableFailure(lastResult)) return lastResult;
    await delay(250 * (attempt + 1));
  }

  return {
    ...lastResult,
    detail: `${lastResult?.detail ?? "request failed"} after ${config.retries + 1} attempts`,
  };
}

async function runCheckAttempt(check) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(check.url, {
      method: check.request?.method ?? "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        Accept: "text/html,application/json",
        "User-Agent": "dz23-public-site-smoke/1.0",
        ...check.request?.headers,
      },
      body: check.request?.body,
    });
    return await check.validate(response);
  } catch {
    return {
      name: check.name,
      ok: false,
      detail: "request failed",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function isRetryableFailure(result) {
  return result.detail === "request failed"
    || result.detail === "versioned asset request failed"
    || [502, 503, 504].includes(result.status);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ok(response, name) {
  return {
    name,
    ok: true,
    status: response.status,
  };
}

function fail(response, name, detail) {
  return {
    name,
    ok: false,
    status: response.status,
    detail,
  };
}

function requireHeaders(response, name, headerNames) {
  for (const headerName of headerNames) {
    if (!response.headers.get(headerName)) {
      return fail(response, name, `expected ${headerName}`);
    }
  }

  const xContentTypeOptions = response.headers.get("x-content-type-options") ?? "";
  if (xContentTypeOptions.toLowerCase() !== "nosniff") {
    return fail(response, name, "expected X-Content-Type-Options nosniff");
  }

  return ok(response, name);
}

async function validateVersionedAssetCache(html, baseUrl, name) {
  const match = html.match(/(?:src|href)="([^"]*\/assets\/[^"]+\.(?:js|css))"/u);
  if (!match?.[1]) return fail({ status: 0 }, name, "expected versioned asset reference");

  const assetUrl = new URL(match[1], baseUrl).toString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(assetUrl, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "*/*",
        "User-Agent": "dz23-public-site-smoke/1.0",
      },
    });

    if (response.status !== 200) return fail(response, name, "expected versioned asset HTTP 200");

    const cacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
    if (
      !cacheControl.includes("public")
      || !cacheControl.includes("max-age=")
      || !cacheControl.includes("immutable")
    ) {
      return fail(response, name, "expected versioned asset Cache-Control public max-age immutable");
    }

    return ok(response, name);
  } catch {
    return {
      name,
      ok: false,
      detail: "versioned asset request failed",
    };
  } finally {
    clearTimeout(timeout);
  }
}
