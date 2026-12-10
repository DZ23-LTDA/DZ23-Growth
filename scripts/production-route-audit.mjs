#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { readRouterRouteInventory } from "./lib/router-route-inventory.mjs";
import { decideSafeInteraction, observableInteractionStateChanged } from "./lib/route-interaction-policy.mjs";

const config = {
  publicBaseUrl: stripTrailingSlash(process.env.PUBLIC_BASE_URL ?? "https://www.dz23.com.br"),
  appBaseUrl: stripTrailingSlash(process.env.E2E_BASE_URL ?? "https://app.dz23.com.br"),
  // ADM-SEP: o Admin Master tem domínio próprio; as rotas "admin" são auditadas nele, com login nele.
  adminBaseUrl: stripTrailingSlash(process.env.ADMIN_BASE_URL ?? "https://adm.dz23.com.br"),
  apiBaseUrl: stripTrailingSlash(process.env.VITE_API_URL ?? "https://api.dz23.com.br"),
  email: process.env.E2E_AUTH_EMAIL ?? "",
  password: resolvePassword(),
  authEnabled: process.env.ROUTE_AUDIT_AUTH !== "false",
  headless: process.env.ROUTE_AUDIT_HEADLESS !== "false",
  routeDelayMs: Number(process.env.ROUTE_AUDIT_DELAY_MS ?? "6000"),
  routeBatchSize: Number(process.env.ROUTE_AUDIT_BATCH_SIZE ?? "5"),
  routeBatchPauseMs: Number(process.env.ROUTE_AUDIT_BATCH_PAUSE_MS ?? "35000"),
  verbose: process.env.ROUTE_AUDIT_VERBOSE === "true",
  inventoryOnly: process.env.ROUTE_AUDIT_INVENTORY_ONLY === "true",
  maxSafeInteractionsPerRoute: Number(process.env.ROUTE_AUDIT_MAX_SAFE_INTERACTIONS ?? "1"),
};

const routeInventory = readRouterRouteInventory();
const marketingRoutes = auditablePaths("marketing");
const publicAppRoutes = auditablePaths("public-app");
const authenticatedRoutes = auditablePaths("authenticated");
const adminRoutes = auditablePaths("admin");
const skippedRoutes = routeInventory.filter((route) => !route.auditable);

if (config.inventoryOnly) {
  console.log(JSON.stringify({
    source: "src/app/router.tsx",
    counts: countInventory(routeInventory),
    routes: routeInventory,
  }, null, 2));
  process.exit(0);
}

const backendContractPendingRoutes = resolveBackendContractPendingRoutes();

const ignoredConsolePatterns = [
  /favicon/i,
  /force_color|no_color/i,
  /deprecated/i,
  /has been blocked by CORS policy/i,
  /Failed to load resource: the server responded with a status of 401/i,
  /Failed to load resource: the server responded with a status of 429/i,
  /Service Worker registration blocked by Playwright/i,
];

if (config.authEnabled && (!config.email || !config.password)) {
  console.error("Missing E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD or E2E_AUTH_PASSWORD_FILE.");
  console.error("Use a secure local/runtime environment. Do not paste credentials in chat or commit them.");
  process.exit(1);
}

const browser = await chromium.launch({ headless: config.headless });
const context = await browser.newContext({
  baseURL: config.appBaseUrl,
  ignoreHTTPSErrors: false,
  serviceWorkers: "block",
});
const page = await context.newPage();

const findings = [];
const findingKeys = new Set();
const pendingDiagnostics = [];
let authenticatedIdentity = { role: "", isPlatformAdmin: false };
// ADM-SEP: papel único da plataforma; `super_admin` é só o apelido legado aceito na leitura.
const PLATFORM_ROLE_NAMES = new Set(["platform_owner", "super_admin"]);
const auditedOrigins = () => [config.publicBaseUrl, config.appBaseUrl, config.adminBaseUrl, config.apiBaseUrl];

page.on("console", (message) => {
  if (!["error", "warning"].includes(message.type())) return;
  const text = sanitize(message.text());
  if (ignoredConsolePatterns.some((pattern) => pattern.test(text))) return;
  addFinding({
    severity: message.type() === "error" ? "HIGH" : "LOW",
    type: "console",
    route: page.url(),
    message: text,
  });
});

page.on("pageerror", (error) => {
  addFinding({
    severity: "HIGH",
    type: "pageerror",
    route: page.url(),
    message: sanitize(error.message),
  });
});

page.on("requestfailed", (request) => {
  const url = request.url();
  if (!auditedOrigins().some((origin) => url.startsWith(origin))) {
    return;
  }
  const errorText = request.failure()?.errorText ?? "failed";
  if (errorText === "net::ERR_ABORTED") {
    return;
  }
  const failedRequest = {
    route: page.url(),
    url,
    method: request.method(),
    headers: request.headers(),
    errorText,
  };

  if (shouldDiagnoseCorsPreflight(failedRequest)) {
    pendingDiagnostics.push(addCorsAwareRequestFailure(failedRequest));
    return;
  }

  addFinding({
    severity: "MEDIUM",
    type: "requestfailed",
    route: failedRequest.route,
    message: `${failedRequest.method} ${sanitizeUrl(url)} ${errorText}`,
  });
});

page.on("response", (response) => {
  const url = response.url();
  if (!auditedOrigins().some((origin) => url.startsWith(origin))) {
    return;
  }
  if (response.status() !== 429 && response.status() < 500) return;
  addFinding({
    severity: response.status() === 429 ? "MEDIUM" : "HIGH",
    type: "http-response",
    route: page.url(),
    message: `${response.request().method()} ${sanitizeUrl(url)} returned HTTP ${response.status()}`,
  });
});

try {
  const marketingResults = [];
  for (const route of marketingRoutes) {
    marketingResults.push(await visitRoute(page, `${config.publicBaseUrl}${route}`, "marketing"));
  }

  const publicAppResults = [];
  for (const route of publicAppRoutes) {
    publicAppResults.push(await visitRoute(page, `${config.appBaseUrl}${route}`, "public-app"));
  }

  const authenticatedResults = [];
  const adminResults = [];

  if (config.authEnabled) {
    await login(page);
    authenticatedIdentity = await readAuthenticatedIdentity(page);

    for (let i = 0; i < authenticatedRoutes.length; i += 1) {
      const route = authenticatedRoutes[i];
      authenticatedResults.push(await visitRoute(page, `${config.appBaseUrl}${route}`, "authenticated"));
      await paceRouteAudit(i + 1, authenticatedRoutes.length);
    }

    await logout(page);

    if (adminRoutes.length > 0) {
      await login(page, { baseUrl: config.adminBaseUrl, landing: /\/visao-geral/u });
      for (let i = 0; i < adminRoutes.length; i += 1) {
        const route = adminRoutes[i];
        adminResults.push(await visitRoute(page, `${config.adminBaseUrl}${route}`, "admin"));
        await paceRouteAudit(i + 1, adminRoutes.length);
      }
    }
  }

  await Promise.allSettled(pendingDiagnostics);
  const hardFindings = findings.filter((finding) => ["BLOCKER", "HIGH", "MEDIUM"].includes(finding.severity));
  const report = {
    ok: hardFindings.length === 0,
    checkedAt: new Date().toISOString(),
    config: {
      publicBaseUrl: config.publicBaseUrl,
      appBaseUrl: config.appBaseUrl,
      adminBaseUrl: config.adminBaseUrl,
      apiBaseUrl: config.apiBaseUrl,
      authEnabled: config.authEnabled,
      authEmail: config.email ? "set" : "missing",
      authPassword: config.password ? "set" : "missing",
    },
    counts: {
      marketingRoutes: marketingResults.length,
      publicAppRoutes: publicAppResults.length,
      authenticatedRoutes: authenticatedResults.length,
      adminRoutes: adminResults.length,
      inventoryRoutes: routeInventory.length,
      skippedRoutes: skippedRoutes.length,
      findings: findings.length,
      blockingFindings: hardFindings.length,
    },
    marketingResults,
    publicAppResults,
    authenticatedResults,
    adminResults,
    skippedRoutes,
    findings,
  };

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
} finally {
  await browser.close();
}

async function login(targetPage, { baseUrl = config.appBaseUrl, landing = /\/dashboard/u } = {}) {
  await targetPage.context().clearCookies();
  await targetPage.goto(`${baseUrl}/auth/login`, { waitUntil: "domcontentloaded" });
  await targetPage.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  await targetPage.getByLabel("E-mail").fill(config.email);
  await targetPage.locator("input#password").fill(config.password);
  const loginStatuses = [];
  const recordLoginResponse = (response) => {
    if (response.url().includes("/api/auth/login") && response.request().method() === "POST") {
      loginStatuses.push(response.status());
    }
  };

  targetPage.on("response", recordLoginResponse);
  try {
    await targetPage.getByRole("button", { name: /^entrar$/i }).click();
    await targetPage.waitForURL(landing, { timeout: 30_000, waitUntil: "domcontentloaded" });
    await targetPage.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
    await delay(1_000);
  } finally {
    targetPage.off("response", recordLoginResponse);
  }

  const sessionState = await targetPage.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}");
    return {
      hasSessionId: typeof persisted.state?.sessionId === "string" && persisted.state.sessionId.length > 0,
      hasUser: Boolean(persisted.state?.user?.id || persisted.state?.user?.userId),
      hasPersistedToken: Boolean(persisted.state?.accessToken || persisted.state?.refreshToken),
    };
  });
  if (!sessionState.hasSessionId || !sessionState.hasUser) {
    throw new Error("login completed without a persisted session identity");
  }
  if (sessionState.hasPersistedToken) {
    throw new Error("login persisted a bearer token in browser storage");
  }
  if (!loginStatuses.includes(200)) {
    throw new Error(`login completed without an observed HTTP 200 response; observed statuses: ${loginStatuses.join(",") || "none"}`);
  }
}

async function readAuthenticatedIdentity(targetPage) {
  return targetPage.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}");
    const user = persisted.state?.user ?? {};
    return {
      role: typeof user.role === "string" ? user.role : "",
      isPlatformAdmin: user.isPlatformAdmin === true,
    };
  });
}

async function logout(targetPage) {
  await targetPage.goto("/dashboard", { waitUntil: "domcontentloaded" });
  const sessionBeforeLogout = await targetPage.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}");
    return persisted.state?.sessionId ? "set" : "missing";
  });
  if (sessionBeforeLogout !== "set") {
    addFinding({
      severity: "HIGH",
      type: "auth",
      route: targetPage.url(),
      message: "logout skipped because the persisted session identity was missing before logout",
    });
    return;
  }

  await targetPage.getByTestId("user-menu-trigger").click();
  await targetPage.getByTestId("logout").click();
  await targetPage.waitForURL(/\/auth\/login/, { timeout: 20_000 });
  const sessionAfterLogout = await targetPage.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}");
    return persisted.state?.sessionId || persisted.state?.user ? "set" : "missing";
  });
  if (sessionAfterLogout !== "missing") {
    addFinding({
      severity: "HIGH",
      type: "auth",
      route: targetPage.url(),
      message: "logout did not clear the persisted session identity",
    });
  }
}

async function visitRoute(targetPage, url, scope) {
  if (config.verbose) {
    console.error(`[route-audit] ${scope} ${sanitizeUrl(url)}`);
  }

  const previousTitle = await targetPage.title().catch(() => "");
  let response;
  try {
    response = await navigateForAudit(targetPage, url, scope);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addFinding({
      severity: "HIGH",
      type: "navigation",
      route: sanitizeUrl(url),
      message: `route navigation failed: ${message}`,
    });

    return {
      scope,
      url: sanitizeUrl(url),
      finalUrl: sanitizeUrl(targetPage.url()),
      status: 0,
      title: await targetPage.title().catch(() => ""),
      ok: false,
    };
  }

  await targetPage.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  await targetPage.waitForFunction(
    ({ targetPath, initialTitle }) => (
      window.location.pathname === targetPath
      && (document.title !== initialTitle || initialTitle === "")
    ),
    {
      targetPath: new URL(url).pathname,
      initialTitle: previousTitle,
    },
    { timeout: 2_000 },
  ).catch(() => undefined);
  await delay(250);

  const bodyState = await targetPage.evaluate(() => {
    const text = document.body?.innerText ?? "";
    return {
      title: document.title,
      url: location.href,
      hasRouteError: /algo deu errado|falha ao carregar|sem conex[aã]o com o servidor|cannot read|runtime error/i.test(text),
      hasSecretLikeText: /(sk_live|sk-proj|whsec_|rk_live|x-internal-service-token|jwt_secret|database_url)/i.test(text),
      hasBackendPendingState: /modulo em validacao|contrato backend publico|permanece bloqueado/i.test(text),
      hasSuperAdminRestrictedState: /area restrita|exclusiva da equipe interna dz23|so super admin dz23 entra aqui/i.test(text.normalize("NFD").replace(/[\u0300-\u036f]/gu, "")),
      textSample: text.slice(0, 240).replace(/\s+/gu, " ").trim(),
    };
  });
  const controls = await classifyVisibleControls(targetPage);
  const interactions = await auditSafeInteractions(targetPage);
  const hasBrokenInteraction = interactions.results.some((interaction) => interaction.classification === "BROKEN_INTERACTION");

  const status = response?.status() ?? 0;
  const result = {
    scope,
    url: sanitizeUrl(url),
    finalUrl: sanitizeUrl(bodyState.url),
    status,
    title: bodyState.title,
    controls,
    interactions,
    ok: status >= 200 && status < 400 && !isUnexpectedAuthRedirect(scope, bodyState.url) && !bodyState.hasRouteError && !bodyState.hasSecretLikeText && !hasBrokenInteraction,
  };

  if (hasBrokenInteraction) {
    addFinding({
      severity: "MEDIUM",
      type: "interaction",
      route: sanitizeUrl(url),
      message: "allowlisted non-destructive control did not produce its declared observable state change",
    });
  }

  if (status >= 400 || status === 0) {
    addFinding({
      severity: "HIGH",
      type: "http",
      route: sanitizeUrl(url),
      message: `route returned HTTP ${status}`,
    });
  }

  if (isUnexpectedAuthRedirect(scope, bodyState.url)) {
    addFinding({
      severity: "HIGH",
      type: "auth",
      route: sanitizeUrl(url),
      message: `authenticated route redirected to login: ${sanitizeUrl(bodyState.url)}`,
    });
  }

  if (bodyState.hasRouteError) {
    addFinding({
      severity: "HIGH",
      type: "ui",
      route: sanitizeUrl(url),
      message: `route rendered an error state: ${bodyState.textSample}`,
    });
  }

  if (bodyState.hasSecretLikeText) {
    addFinding({
      severity: "BLOCKER",
      type: "security",
      route: sanitizeUrl(url),
      message: "route rendered secret-like text",
    });
  }

  const routePath = new URL(url).pathname;
  if (scope === "authenticated" && backendContractPendingRoutes.has(routePath) && !bodyState.hasBackendPendingState) {
    addFinding({
      severity: "HIGH",
      type: "backend-contract",
      route: sanitizeUrl(url),
      message: "backend-pending route did not render the controlled contract-pending state",
    });
  }

  if (scope === "admin") {
    const isSuperAdmin = PLATFORM_ROLE_NAMES.has(authenticatedIdentity.role) || authenticatedIdentity.isPlatformAdmin;
    if (!isSuperAdmin && !bodyState.hasSuperAdminRestrictedState) {
      addFinding({
        severity: "BLOCKER",
        type: "authorization",
        route: sanitizeUrl(url),
        message: "non-privileged identity reached an admin route without the controlled restricted state",
      });
    }
    if (isSuperAdmin && bodyState.hasSuperAdminRestrictedState) {
      addFinding({
        severity: "HIGH",
        type: "authorization",
        route: sanitizeUrl(url),
        message: "platform administrator was denied by the frontend admin guard",
      });
    }
  }

  return result;
}

async function auditSafeInteractions(targetPage) {
  const candidates = targetPage.locator('button[role="tab"], button[aria-expanded][aria-controls]');
  const results = [];
  const candidateCount = Math.min(await candidates.count(), config.maxSafeInteractionsPerRoute);

  for (let index = 0; index < candidateCount; index += 1) {
    const control = candidates.nth(index);
    const descriptor = await describeInteractionControl(control).catch(() => null);
    const decision = decideSafeInteraction(descriptor);
    if (!decision.allowed) {
      results.push({ controlIndex: index, classification: decision.classification, reason: decision.reason });
      continue;
    }

    const before = await readObservableInteractionState(control, decision.kind).catch(() => null);
    if (!before) {
      results.push({ controlIndex: index, kind: decision.kind, classification: "ACTION_ENABLED_UNVERIFIED", reason: "OBSERVABLE_STATE_UNAVAILABLE" });
      continue;
    }

    await control.click({ timeout: 2_000 }).catch(() => undefined);
    const after = await readObservableInteractionState(control, decision.kind).catch(() => null);
    const verified = observableInteractionStateChanged(before, after, decision.kind);
    results.push({
      controlIndex: index,
      kind: decision.kind,
      classification: verified ? "WORKING" : "BROKEN_INTERACTION",
      proof: verified ? decision.observableProof : "EXPECTED_OBSERVABLE_STATE_DID_NOT_CHANGE",
    });
  }

  return {
    candidates: await candidates.count(),
    exercised: results.filter((result) => result.classification === "WORKING" || result.classification === "BROKEN_INTERACTION").length,
    truncated: await candidates.count() > candidateCount,
    results,
  };
}

async function describeInteractionControl(control) {
  return control.evaluate((element) => {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
      disabled: element.matches(":disabled") || element.getAttribute("aria-disabled") === "true",
      insideForm: Boolean(element.closest("form")),
      tagName: element.tagName.toLowerCase(),
      type: element.getAttribute("type") ?? "",
      role: element.getAttribute("role") ?? element.tagName.toLowerCase(),
      ariaControls: element.getAttribute("aria-controls"),
      ariaSelected: element.getAttribute("aria-selected"),
      ariaExpanded: element.getAttribute("aria-expanded"),
    };
  });
}

async function readObservableInteractionState(control, kind) {
  return control.evaluate((element, interactionKind) => {
    const targetId = element.getAttribute("aria-controls");
    const target = targetId ? document.getElementById(targetId) : null;
    if (!target) return null;
    const targetStyle = window.getComputedStyle(target);
    const targetVisible = !target.hidden && target.getAttribute("aria-hidden") !== "true"
      && targetStyle.display !== "none" && targetStyle.visibility !== "hidden";
    return interactionKind === "TAB_SELECTION"
      ? { declared: element.getAttribute("aria-selected"), targetVisible }
      : { declared: element.getAttribute("aria-expanded"), targetVisible };
  }, kind);
}

async function classifyVisibleControls(targetPage) {
  const controls = await targetPage.locator(
    'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="switch"], [role="checkbox"], [role="tab"], [role="menuitem"]',
  ).evaluateAll((elements) => elements
    .filter((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    })
    .slice(0, 250)
    .map((element, controlIndex) => {
      const html = element;
      const role = html.getAttribute("role") || html.tagName.toLowerCase();
      const hasAccessibleName = Boolean(
        html.getAttribute("aria-label")
        || html.getAttribute("aria-labelledby")
        || html.getAttribute("name")
        || html.textContent?.trim(),
      );
      const disabled = html.matches(":disabled") || html.getAttribute("aria-disabled") === "true";
      const explanation = html.getAttribute("title") || html.getAttribute("aria-description") || html.getAttribute("data-disabled-reason") || "";
      const href = html instanceof HTMLAnchorElement ? html.getAttribute("href") : null;
      let classification;
      if (disabled) classification = explanation ? "DISABLED_EXPLAINED" : "DISABLED_UNEXPLAINED";
      else if (href) classification = "NAVIGATION_TARGET";
      else if (["input", "select", "textarea"].includes(html.tagName.toLowerCase())) classification = "INPUT_AVAILABLE";
      else classification = "ACTION_ENABLED_UNVERIFIED";
      return {
        controlIndex,
        role,
        hasAccessibleName,
        classification,
        ...(href ? { navigationKind: href.startsWith("http") ? "external" : "internal" } : {}),
      };
    }));

  return {
    total: controls.length,
    truncated: controls.length === 250,
    classifications: controls.reduce((counts, control) => {
      counts[control.classification] = (counts[control.classification] ?? 0) + 1;
      return counts;
    }, {}),
    items: controls,
  };
}

async function navigateForAudit(targetPage, url, scope) {
  if (["authenticated", "admin"].includes(scope) && new URL(url).origin === new URL(targetPage.url()).origin) {
    await targetPage.evaluate((targetUrl) => {
      window.history.pushState(null, "", targetUrl);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, url);
    await targetPage.waitForURL((currentUrl) => currentUrl.pathname === new URL(url).pathname, { timeout: 5_000 });
    return { status: () => 200 };
  }

  return targetPage.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
}

function isUnexpectedAuthRedirect(scope, finalUrl) {
  return ["authenticated", "admin"].includes(scope) && /\/auth\/login/u.test(finalUrl);
}

function resolvePassword() {
  if (process.env.E2E_AUTH_PASSWORD) return process.env.E2E_AUTH_PASSWORD;
  const file = process.env.E2E_AUTH_PASSWORD_FILE;
  if (!file) return "";
  return readFileSync(file, "utf8").trim();
}

function auditablePaths(scope) {
  return routeInventory
    .filter((route) => route.scope === scope && route.auditable)
    .map((route) => route.auditPath ?? route.path);
}

function countInventory(inventory) {
  return inventory.reduce((counts, route) => {
    counts.total += 1;
    counts[route.scope] = (counts[route.scope] ?? 0) + 1;
    if (!route.auditable) counts.skipped += 1;
    return counts;
  }, { total: 0, skipped: 0 });
}

function resolveBackendContractPendingRoutes() {
  const navigationSource = readFileSync("src/config/navigation.ts", "utf8");
  const pendingIds = extractStringArray(
    navigationSource,
    "BACKEND_CONTRACT_PENDING_NAV_IDS",
  );
  const routesById = new Map();

  for (const line of navigationSource.split(/\r?\n/u)) {
    const match = line.match(/\{\s*id:\s*"(?<id>[^"]+)"[\s\S]*?\bpath:\s*"(?<path>[^"]+)"/u);
    if (match?.groups) {
      routesById.set(match.groups.id, match.groups.path);
    }
  }

  const missingIds = pendingIds.filter((id) => !routesById.has(id));
  if (missingIds.length > 0) {
    throw new Error(`Pending navigation ids without route path: ${missingIds.join(", ")}`);
  }

  return new Set(pendingIds.map((id) => routesById.get(id)));
}

function extractStringArray(source, exportName) {
  const marker = `export const ${exportName}`;
  const markerIndex = source.indexOf(marker);
  const assignmentIndex = markerIndex >= 0 ? source.indexOf("=", markerIndex + marker.length) : -1;
  const arrayStart = assignmentIndex >= 0 ? source.indexOf("[", assignmentIndex) : -1;

  if (arrayStart < 0) {
    throw new Error(`Unable to find ${exportName} in navigation source`);
  }

  let depth = 0;
  let arrayEnd = -1;
  for (let index = arrayStart; index < source.length; index += 1) {
    const char = source[index];
    if (char === "[") depth += 1;
    if (char === "]") depth -= 1;
    if (depth === 0) {
      arrayEnd = index;
      break;
    }
  }

  if (arrayEnd < 0) {
    throw new Error(`Unable to parse ${exportName} in navigation source`);
  }

  const items = source.slice(arrayStart + 1, arrayEnd);
  return [...items.matchAll(/"(?<value>[^"]+)"/gu)].map((item) => item.groups.value);
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function sanitize(value) {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gu, "Bearer [redacted]")
    .replace(/(accessToken|refreshToken|password|secret|token)["':=\s]+[A-Za-z0-9._~+/=-]+/giu, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[jwt-redacted]");
}

function sanitizeUrl(url) {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (/token|secret|password|key|code/i.test(key)) {
        parsed.searchParams.set(key, "[redacted]");
      }
    }
    return parsed.toString();
  } catch {
    return sanitize(url);
  }
}

function addFinding(finding) {
  const sanitized = {
    ...finding,
    route: sanitizeUrl(finding.route),
    message: sanitize(finding.message),
  };
  const key = `${sanitized.severity}|${sanitized.type}|${sanitized.route}|${sanitized.message}`;
  if (findingKeys.has(key)) return;
  findingKeys.add(key);
  findings.push(sanitized);
}

function shouldDiagnoseCorsPreflight(request) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return false;
  }

  try {
    const requestOrigin = new URL(request.url).origin;
    return requestOrigin === new URL(config.apiBaseUrl).origin
      && /cors|err_failed|failed/i.test(request.errorText);
  } catch {
    return false;
  }
}

async function addCorsAwareRequestFailure(request) {
  const preflight = await checkCorsPreflight(request);
  if (preflight.ok) {
    addFinding({
      severity: "LOW",
      type: "requestfailed-transient",
      route: request.route,
      message: `${request.method} ${sanitizeUrl(request.url)} ${request.errorText}; CORS preflight recheck passed (${preflight.detail})`,
    });
    return;
  }

  addFinding({
    severity: "MEDIUM",
    type: "requestfailed",
    route: request.route,
    message: `${request.method} ${sanitizeUrl(request.url)} ${request.errorText}; CORS preflight recheck failed (${preflight.detail})`,
  });
}

async function checkCorsPreflight(request) {
  const origin = new URL(config.appBaseUrl).origin;
  const requestedHeaders = corsPreflightHeaderNames(request.headers);
  const headers = {
    Origin: origin,
    "Access-Control-Request-Method": request.method,
    ...(requestedHeaders ? { "Access-Control-Request-Headers": requestedHeaders } : {}),
    "User-Agent": "dz23-route-audit-cors-diagnostic/1.0",
  };

  try {
    const response = await fetch(request.url, {
      method: "OPTIONS",
      headers,
      redirect: "manual",
    });
    const allowOrigin = response.headers.get("access-control-allow-origin") ?? "";
    const allowMethods = response.headers.get("access-control-allow-methods")?.toLowerCase() ?? "";
    const allowHeaders = response.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";

    if (response.status < 200 || response.status >= 300) {
      return { ok: false, detail: `HTTP ${response.status}` };
    }
    if (allowOrigin !== origin) {
      return { ok: false, detail: `Access-Control-Allow-Origin=${allowOrigin || "missing"}` };
    }
    if (!allowMethods.split(/\s*,\s*/u).includes(request.method.toLowerCase())) {
      return { ok: false, detail: `Access-Control-Allow-Methods missing ${request.method}` };
    }

    const missingHeaders = requestedHeaders
      .split(/\s*,\s*/u)
      .filter(Boolean)
      .filter((headerName) => !allowHeaders.split(/\s*,\s*/u).includes(headerName));
    if (missingHeaders.length > 0) {
      return { ok: false, detail: `Access-Control-Allow-Headers missing ${missingHeaders.join(",")}` };
    }

    return { ok: true, detail: `HTTP ${response.status}` };
  } catch {
    return { ok: false, detail: "OPTIONS request failed" };
  }
}

function corsPreflightHeaderNames(headers) {
  const ignoredHeaders = new Set([
    "accept",
    "accept-language",
    "content-language",
    "cookie",
    "host",
    "origin",
    "referer",
    "user-agent",
    "content-length",
  ]);
  const names = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .filter((name) => !ignoredHeaders.has(name))
    .filter((name) => !name.startsWith("sec-"))
    .sort();

  return [...new Set(names)].join(",");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function paceRouteAudit(position, total) {
  if (position < total) {
    console.error(`[route-audit] checked ${position}/${total}; pacing ${config.routeDelayMs}ms`);
    await delay(config.routeDelayMs);
  }

  if (config.routeBatchSize > 0 && position < total && position % config.routeBatchSize === 0) {
    console.error(`[route-audit] batch ${position}/${total}; pausing ${config.routeBatchPauseMs}ms`);
    await delay(config.routeBatchPauseMs);
  }
}
