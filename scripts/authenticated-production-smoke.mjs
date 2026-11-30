#!/usr/bin/env node
import { readFileSync } from "node:fs";

const CHECKOUT_CONFIRMATION = "professional-monthly";

class SmokeError extends Error {
  constructor(code, details) {
    super(code);
    this.name = "SmokeError";
    this.code = code;
    this.details = details;
  }
}

const result = {
  ok: false,
  checkedAt: new Date().toISOString(),
  target: {
    apiBaseUrl: stripTrailingSlash(process.env.AUTH_SMOKE_API_BASE_URL ?? process.env.API_BASE_URL ?? process.env.VITE_API_URL ?? "https://api.dz23.com.br"),
    appBaseUrl: stripTrailingSlash(process.env.AUTH_SMOKE_APP_BASE_URL ?? "https://app.dz23.com.br"),
    email: maskEmail(process.env.AUTH_SMOKE_EMAIL),
    tenantSlug: process.env.AUTH_SMOKE_TENANT_SLUG ? "set" : "default-or-unscoped",
    companySlug: process.env.AUTH_SMOKE_COMPANY_SLUG ? "set" : "default-or-unscoped",
    passwordSource: passwordSource(),
    checkoutConfirmation: process.env.AUTH_SMOKE_CHECKOUT_MODE === "skip"
      ? "skipped"
      : process.env.AUTH_SMOKE_CHECKOUT_CONFIRM === CHECKOUT_CONFIRMATION ? "set" : "missing",
  },
  checks: [],
};

try {
  const config = resolveConfig();

  const login = await postJson(config, "/api/auth/login", {
    email: config.email,
    password: config.password,
    ...(config.tenantSlug ? { tenantSlug: config.tenantSlug } : {}),
    ...(config.companySlug ? { companySlug: config.companySlug } : {}),
  });
  pushCheck("POST /api/auth/login", login, {
    hasAccessToken: isNonEmptyString(readPath(login.data, "accessToken")),
    hasRefreshCookie: login.refreshCookieSet,
    hasSessionId: isNonEmptyString(readPath(login.data, "sessionId")),
  });
  assertOk(login, "AUTH_LOGIN_FAILED");

  const accessToken = requireString(readPath(login.data, "accessToken"), "AUTH_LOGIN_ACCESS_TOKEN_MISSING");
  const loginSessionId = requireString(readPath(login.data, "sessionId"), "AUTH_LOGIN_SESSION_ID_MISSING");
  if (!login.refreshCookieSet || !config.refreshCookie) {
    throw new SmokeError("AUTH_LOGIN_REFRESH_COOKIE_MISSING");
  }

  const me = await getJson(config, "/api/auth/me", accessToken);
  pushCheck("GET /api/auth/me", me, {
    hasTenantId: isNonEmptyString(readPath(me.data, "tenant.tenantId")),
    companyCount: Array.isArray(readPath(me.data, "companies")) ? readPath(me.data, "companies").length : 0,
    effectiveRole: safeString(readPath(me.data, "effectiveRole")),
  });
  assertOk(me, "AUTH_ME_FAILED");

  const tenantId = requireString(
    readPath(me.data, "tenant.tenantId") ?? readPath(login.data, "tenant.tenantId"),
    "TENANT_ID_MISSING",
  );
  const companyId = requireString(
    readPath(me.data, "companies.0.companyId") ?? readPath(login.data, "companies.0.companyId"),
    "COMPANY_ID_MISSING",
  );
  const currentSessionId = requireString(
    readPath(me.data, "currentSession.sessionId") ?? loginSessionId,
    "CURRENT_SESSION_ID_MISSING",
  );

  const sessions = await getJson(config, "/api/auth/sessions", accessToken);
  pushCheck("GET /api/auth/sessions", sessions, {
    sessionCount: Array.isArray(readPath(sessions.data, "sessions")) ? readPath(sessions.data, "sessions").length : 0,
    hasCurrentSession: hasCurrentSession(sessions.data, currentSessionId),
  });
  assertOk(sessions, "AUTH_SESSIONS_FAILED");

  const licenseStatus = await getJson(
    config,
    `/api/license/status?companyId=${encodeURIComponent(companyId)}`,
    accessToken,
  );
  pushCheck("GET /api/license/status", licenseStatus, {
    allowed: readPath(licenseStatus.data, "allowed") === true,
    status: safeString(readPath(licenseStatus.data, "status")),
    reasonCode: safeString(readPath(licenseStatus.data, "reasonCode")),
  });
  assertOk(licenseStatus, "LICENSE_STATUS_FAILED");

  if (config.checkoutEnabled) {
    const billingPlans = await getJson(config, "/api/billing/plans");
    const professionalMonthly = findPlan(billingPlans.data, "professional");
    pushCheck("GET /api/billing/plans", billingPlans, {
      planCount: Array.isArray(readPath(billingPlans.data, "plans")) ? readPath(billingPlans.data, "plans").length : 0,
      professionalMonthlyCheckout: professionalMonthly?.checkout?.monthly === true,
      checkoutProvider: safeString(professionalMonthly?.checkout?.provider),
      checkoutEnvironment: safeString(professionalMonthly?.checkout?.environment),
    });
    assertOk(billingPlans, "BILLING_PLANS_FAILED");
    if (professionalMonthly?.checkout?.monthly !== true) {
      throw new SmokeError("BILLING_PROFESSIONAL_MONTHLY_CHECKOUT_UNAVAILABLE");
    }

    if (professionalMonthly?.checkout?.environment === "test") {
      const checkout = await postJson(config, "/api/billing/checkout/session", {
        tenantId,
        companyId,
        planCode: "professional",
        interval: "monthly",
        successUrl: `${config.appBaseUrl}/planos?checkout=success&smoke=authenticated`,
        cancelUrl: `${config.appBaseUrl}/planos?checkout=cancel&smoke=authenticated`,
      }, accessToken);
      pushCheck("POST /api/billing/checkout/session", checkout, {
        hasCheckoutSessionId: isNonEmptyString(readPath(checkout.data, "checkoutSessionId")),
        hasRedirectUrl: isNonEmptyString(readPath(checkout.data, "url")),
        redirectHost: safeHost(readPath(checkout.data, "url")),
      });
      assertOk(checkout, "BILLING_CHECKOUT_FAILED");
      if (!isNonEmptyString(readPath(checkout.data, "checkoutSessionId")) || !isNonEmptyString(readPath(checkout.data, "url"))) {
        throw new SmokeError("BILLING_CHECKOUT_INVALID_RESPONSE");
      }
    } else {
      result.checks.push({
        name: "POST /api/billing/checkout/session",
        status: "not_executed_live_or_unknown_provider",
        checkoutEnvironment: safeString(professionalMonthly?.checkout?.environment),
      });
    }
  }

  const loginRefreshCookie = config.refreshCookie;
  const refresh = await postJson(config, "/api/auth/refresh", { sessionId: currentSessionId });
  pushCheck("POST /api/auth/refresh", refresh, {
    hasAccessToken: isNonEmptyString(readPath(refresh.data, "accessToken")),
    refreshCookieRotated: refresh.refreshCookieSet && config.refreshCookie !== loginRefreshCookie,
  });
  assertOk(refresh, "AUTH_REFRESH_FAILED");
  if (!refresh.refreshCookieSet || !config.refreshCookie || config.refreshCookie === loginRefreshCookie) {
    throw new SmokeError("AUTH_REFRESH_COOKIE_NOT_ROTATED");
  }
  const refreshedAccessToken = requireString(readPath(refresh.data, "accessToken"), "AUTH_REFRESH_ACCESS_TOKEN_MISSING");

  const logout = await postJson(config, "/api/auth/logout", {
    sessionId: currentSessionId,
    revokeAllDevices: false,
  }, refreshedAccessToken);
  pushCheck("POST /api/auth/logout", logout, {
    loggedOut: readPath(logout.data, "loggedOut") === true,
    revokedAllDevices: readPath(logout.data, "revokedAllDevices") === true,
  });
  assertOk(logout, "AUTH_LOGOUT_FAILED");

  const meAfterLogout = await getJson(config, "/api/auth/me", refreshedAccessToken);
  pushCheck("GET /api/auth/me after logout", meAfterLogout, {
    expectedStatus: 401,
  }, meAfterLogout.status === 401);
  if (meAfterLogout.status !== 401) {
    throw new SmokeError(`AUTH_ME_AFTER_LOGOUT_EXPECTED_401_GOT_${meAfterLogout.status}`);
  }

  result.ok = true;
} catch (error) {
  result.ok = false;
  result.failure = sanitizeError(error);
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify(result, null, 2));
}

function resolveConfig() {
  const apiBaseUrl = safeBaseUrl(result.target.apiBaseUrl, "AUTH_SMOKE_API_BASE_URL");
  const appBaseUrl = safeBaseUrl(result.target.appBaseUrl, "AUTH_SMOKE_APP_BASE_URL");
  const email = process.env.AUTH_SMOKE_EMAIL?.trim();
  const password = resolvePassword();
  const checkoutEnabled = process.env.AUTH_SMOKE_CHECKOUT_MODE !== "skip";
  const missing = [];

  if (!email) missing.push("AUTH_SMOKE_EMAIL");
  if (!password) missing.push("AUTH_SMOKE_PASSWORD or AUTH_SMOKE_PASSWORD_FILE");
  if (checkoutEnabled && process.env.AUTH_SMOKE_CHECKOUT_CONFIRM !== CHECKOUT_CONFIRMATION) {
    missing.push(`AUTH_SMOKE_CHECKOUT_CONFIRM=${CHECKOUT_CONFIRMATION}`);
  }

  if (missing.length > 0) {
    throw new SmokeError("AUTH_SMOKE_REQUIRED_ENV_MISSING", { missing });
  }

  return {
    apiBaseUrl,
    appBaseUrl,
    email,
    password,
    tenantSlug: process.env.AUTH_SMOKE_TENANT_SLUG?.trim(),
    companySlug: process.env.AUTH_SMOKE_COMPANY_SLUG?.trim(),
    checkoutEnabled,
    refreshCookie: undefined,
  };
}

async function getJson(config, path, accessToken) {
  return requestJson(config, "GET", path, undefined, accessToken);
}

async function postJson(config, path, body, accessToken) {
  return requestJson(config, "POST", path, body, accessToken);
}

async function requestJson(config, method, path, body, accessToken) {
  const response = await fetch(`${config.apiBaseUrl}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      Origin: config.appBaseUrl,
      ...(config.refreshCookie ? { Cookie: config.refreshCookie } : {}),
      "User-Agent": "dz23-authenticated-production-smoke/1.0",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const parsed = parseJson(text);
  const refreshCookie = parseRefreshCookie(response.headers.get("set-cookie"));
  if (refreshCookie) config.refreshCookie = refreshCookie;

  return {
    status: response.status,
    ok: response.ok && parsed?.success !== false,
    code: safeString(parsed?.error?.code ?? parsed?.code),
    data: parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed,
    refreshCookieSet: Boolean(refreshCookie && !refreshCookie.endsWith("=")),
  };
}

function parseRefreshCookie(setCookie) {
  if (!isNonEmptyString(setCookie)) return undefined;
  const pair = setCookie.split(";", 1)[0]?.trim();
  if (!pair || !pair.includes("=")) return undefined;
  return pair;
}

function pushCheck(name, response, extra = {}, forcedOk) {
  const ok = typeof forcedOk === "boolean" ? forcedOk : response.ok;
  result.checks.push({
    name,
    ok,
    status: response.status,
    ...(ok || !response.code ? {} : { errorCode: response.code }),
    ...extra,
  });
}

function assertOk(response, code) {
  if (response.ok) return;
  throw new SmokeError(response.code || code);
}

function requireString(value, code) {
  if (isNonEmptyString(value)) return value;
  throw new SmokeError(code);
}

function resolvePassword() {
  if (process.env.AUTH_SMOKE_PASSWORD) {
    return process.env.AUTH_SMOKE_PASSWORD;
  }
  const passwordFile = process.env.AUTH_SMOKE_PASSWORD_FILE;
  if (!passwordFile) {
    return "";
  }
  return readFileSync(passwordFile, "utf8").trim();
}

function passwordSource() {
  if (process.env.AUTH_SMOKE_PASSWORD) return "env";
  if (process.env.AUTH_SMOKE_PASSWORD_FILE) return "file";
  return "missing";
}

function safeBaseUrl(value, envName) {
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("invalid protocol");
    }
    return stripTrailingSlash(parsed.toString());
  } catch {
    throw new SmokeError(`${envName}_INVALID_URL`);
  }
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/u, "");
}

function parseJson(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { success: false, error: { code: "RESPONSE_NOT_JSON" } };
  }
}

function readPath(value, path) {
  return path.split(".").reduce((current, key) => {
    if (current === undefined || current === null) return undefined;
    if (Array.isArray(current) && /^\d+$/u.test(key)) return current[Number(key)];
    if (typeof current === "object" && key in current) return current[key];
    return undefined;
  }, value);
}

function findPlan(data, code) {
  const plans = readPath(data, "plans");
  return Array.isArray(plans) ? plans.find((plan) => plan?.code === code) : undefined;
}

function hasCurrentSession(data, sessionId) {
  const sessions = readPath(data, "sessions");
  return Array.isArray(sessions)
    && sessions.some((session) => session?.sessionId === sessionId && session?.current === true);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function safeString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function safeHost(value) {
  if (!isNonEmptyString(value)) return undefined;
  try {
    return new URL(value).host;
  } catch {
    return "invalid-url";
  }
}

function maskEmail(value) {
  if (!value) return "missing";
  const [local, domain] = value.split("@");
  if (!local || !domain) return "set";
  return `${local.slice(0, 1)}***@${domain}`;
}

function sanitizeError(error) {
  if (error instanceof SmokeError) {
    return {
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return { code: "AUTHENTICATED_PRODUCTION_SMOKE_FAILED" };
}
