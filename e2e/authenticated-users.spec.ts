import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { exigeAlvoExplicito, urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { expectAdminMasterOutsideCommonApp } from "./helpers/admin-master-host";

// F1-FIX10: fala com a API de produção; sem alvo explícito o e2e local pula este arquivo.
exigeAlvoExplicito();

const apiBaseUrl = urlDaApiDoE2E();

const adminCredentials = {
  email: process.env.E2E_ADMIN_EMAIL ?? "adm@dz23.com.br",
  password: resolvePassword("E2E_ADMIN_PASSWORD", "E2E_ADMIN_PASSWORD_FILE"),
};

const testCredentials = {
  email: process.env.E2E_TEST_EMAIL ?? "teste@teste.com.br",
  password: resolvePassword("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE"),
};

function resolvePassword(passwordEnvName: string, passwordFileEnvName: string): string {
  const direct = process.env[passwordEnvName];
  if (direct) return direct;
  const file = process.env[passwordFileEnvName];
  return file ? readFileSync(file, "utf8").trim() : "";
}

type ConsoleIssue = {
  type: string;
  text: string;
};

test.use({ trace: "off" });

test.describe("DZ23 authenticated frontend users", () => {
  test.describe.configure({ timeout: 180_000 });

  test("admin platform owner can access dashboard, is sent to the Admin Master host, license, checkout and logout", async ({ page }, testInfo) => {
    test.skip(!adminCredentials.password, "Set the admin password through the secure wrapper.");
    const issues = collectCriticalConsoleIssues(page, testInfo.project.name);

    await loginThroughUi(page, adminCredentials.email, adminCredentials.password);
    await expect(page.getByRole("main")).toContainText(/bom dia|boa tarde|boa noite/i);

    const authz = await readAuthorizationState(page);
    expect(isPlatformOwner(authz)).toBe(true);

    // ADM-SEP: o Admin Master não abre dentro do app comum; o endereço antigo leva ao host próprio.
    await page.goto("/admin-master/overview", { waitUntil: "domcontentloaded" });
    await expectAdminMasterOutsideCommonApp(page, "/visao-geral");
    await page.goto("/dashboard", { waitUntil: "domcontentloaded" });

    await assertEnterpriseLicenseVisible(page);
    await assertProfessionalCheckout(page, { expectedStatuses: [200] });

    await logout(page);
    assertNoCriticalConsoleIssues(issues);
  });

  test("test operator can use dashboard and Enterprise license without Admin Master access", async ({ page }, testInfo) => {
    test.skip(!testCredentials.password, "Set the test-user password through the secure wrapper.");
    const issues = collectCriticalConsoleIssues(page, testInfo.project.name);

    await loginThroughUi(page, testCredentials.email, testCredentials.password);
    await expect(page.getByRole("main")).toContainText(/bom dia|boa tarde|boa noite/i);

    const authz = await readAuthorizationState(page);
    expect(isPlatformOwner(authz)).toBe(false);
    expect(authz.permissions).not.toEqual(expect.arrayContaining(["platform.admin", "platform.read"]));

    // ADM-SEP: nenhuma tela da plataforma no app comum; no host do admin vale o login e o gate próprios.
    await page.goto("/admin-master/overview", { waitUntil: "domcontentloaded" });
    await expectAdminMasterOutsideCommonApp(page, "/visao-geral");
    await page.goto("/dashboard", { waitUntil: "domcontentloaded" });

    await assertEnterpriseLicenseVisible(page);
    await assertProfessionalCheckout(page, { expectedStatuses: [403] });

    await logout(page);
    assertNoCriticalConsoleIssues(issues);
  });
});

async function loginThroughUi(page: Page, email: string, password: string) {
  await page.context().clearCookies();
  await page.goto("/auth/login", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  await page.getByLabel("E-mail").fill(email);
  const passwordInput = page.locator("input#password");
  await passwordInput.fill(password);
  const submittedCredentialsPromise = page.waitForRequest(
    (request) => request.url() === `${apiBaseUrl}/api/auth/login` && request.method() === "POST",
    { timeout: 30_000 },
  ).then(async (request) => {
    const submitted = request.postDataJSON() as { email?: unknown; password?: unknown };
    const headers = await request.allHeaders();
    return {
      emailMatches: submitted.email === email,
      passwordMatches: submitted.password === password,
      hasTenantHeader: headers["x-tenant-id"] !== undefined,
      hasAuthorizationHeader: headers.authorization !== undefined,
      origin: headers.origin ?? null,
      fetchSite: headers["sec-fetch-site"] ?? null,
    };
  });
  const loginResponsePromise = page.waitForResponse(
    (response) => response.url() === `${apiBaseUrl}/api/auth/login` && response.request().method() === "POST",
    { timeout: 30_000 },
  );
  await page.getByRole("button", { name: /^entrar$/i }).click();
  const [loginResponse, submittedCredentials] = await Promise.all([
    loginResponsePromise,
    submittedCredentialsPromise,
  ]);
  // Limpar o campo é higiene: evita a senha sobrar no DOM de um artefato de
  // falha. Mas a essa altura o app já navegou para o painel e o input não
  // existe mais, então `fill` fica repetindo até esgotar o tempo — e sem limite
  // explícito ele herda o timeout do TESTE, 180 s. O `.catch` só dispara depois
  // disso, quando o teste já morreu. Era por isso que este teste nunca passava,
  // e a falha aparecia atribuída à asserção seguinte, que nem chegava a rodar.
  await passwordInput.fill("", { timeout: 1_000 }).catch(() => undefined);
  expect(submittedCredentials).toEqual({
    emailMatches: true,
    passwordMatches: true,
    hasTenantHeader: false,
    hasAuthorizationHeader: false,
    origin: "https://app.dz23.com.br",
    fetchSite: "same-site",
  });
  const responseBody = await loginResponse.json().catch(() => null) as unknown;
  const responseSummary = summarizeLoginResponse(responseBody, loginResponse);
  expect(
    responseSummary,
    "Expected a successful login response without persisting the submitted credential in failure artifacts.",
  ).toMatchObject({ status: 200 });
  await page.waitForURL(/\/dashboard/, { timeout: 30_000 });
}

function summarizeLoginResponse(body: unknown, response: import("@playwright/test").Response) {
  const raw = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const error = raw.error && typeof raw.error === "object" ? raw.error as Record<string, unknown> : {};
  return {
    status: response.status(),
    code: extractServerCode(body),
    message: typeof raw.message === "string" ? raw.message : typeof error.message === "string" ? error.message : null,
    requestId: response.headers()["x-request-id"] ?? null,
  };
}

async function readAuthorizationState(page: Page) {
  return page.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as {
      state?: {
        effectiveRole?: string | null;
        permissions?: string[];
        user?: {
          role?: string | null;
          permissions?: string[];
          isPlatformAdmin?: boolean;
        } | null;
      };
    };
    const state = persisted.state ?? {};
    const user = state.user ?? null;
    const permissions = Array.from(new Set([...(state.permissions ?? []), ...(user?.permissions ?? [])]));

    return {
      role: user?.role ?? state.effectiveRole ?? null,
      effectiveRole: state.effectiveRole ?? null,
      isPlatformAdmin: user?.isPlatformAdmin === true,
      permissions,
    };
  });
}

function isPlatformOwner(authz: Awaited<ReturnType<typeof readAuthorizationState>>) {
  return (
    authz.role === "platform_owner"
    || authz.effectiveRole === "platform_owner"
    || authz.isPlatformAdmin
    || authz.permissions.includes("platform.admin")
    || authz.permissions.includes("platform.read")
  );
}

function extractServerCode(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as {
    code?: unknown;
    error?: {
      code?: unknown;
    };
    details?: {
      serverCode?: unknown;
    };
  };
  const code = raw.code ?? raw.error?.code ?? raw.details?.serverCode;
  return typeof code === "string" ? code : null;
}

async function assertEnterpriseLicenseVisible(page: Page) {
  await page.goto("/planos", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/planos/);
  await expect(page.getByRole("main")).toContainText(/licen[çc]a atual|plano atual|recursos habilitados/i);
  await expect(page.getByRole("main")).toContainText(/performance/i);
}

async function assertProfessionalCheckout(
  page: Page,
  options: { expectedStatuses: number[] },
) {
  const checkoutPage = await page.context().newPage();
  const checkoutProviderDomains = ["stripe.com"] as const;
  await checkoutPage.route("https://**/*", async (route) => {
    const hostname = new URL(route.request().url()).hostname.toLowerCase();
    const isCheckoutProvider = checkoutProviderDomains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    );

    if (isCheckoutProvider) {
      await route.abort("aborted");
      return;
    }

    await route.continue();
  });

  try {
    const plansResponse = await checkoutPage.request.get(`${apiBaseUrl}/api/billing/plans`);
    expect(plansResponse.status()).toBe(200);
    const plansBody = await plansResponse.json() as {
      data?: { plans?: Array<{ code?: string; checkout?: { environment?: string } }> };
    };
    const environment = plansBody.data?.plans?.find((plan) => plan.code === "professional")?.checkout?.environment;

    await checkoutPage.goto("/checkout?plan=professional&cycle=monthly", { waitUntil: "domcontentloaded" });
    const confirmButton = checkoutPage.getByRole("button", { name: /confirmar e ir para pagamento/i });
    await expect(confirmButton).toBeVisible();

    // A successful checkout request creates a provider-side charge/session. Production
    // audits must prove the UI and authorization boundary without mutating live providers.
    if (options.expectedStatuses.includes(200) && environment !== "test") {
      expect(["live", "unknown", undefined]).toContain(environment);
      return;
    }

    const checkoutResponsePromise = checkoutPage.waitForResponse(
      (response) => response.url() === `${apiBaseUrl}/api/billing/checkout/session`,
      { timeout: 30_000 },
    );
    await confirmButton.click();
    const checkoutResponse = await checkoutResponsePromise;
    expect(options.expectedStatuses).toContain(checkoutResponse.status());
  } finally {
    await checkoutPage.close().catch(() => undefined);
    await page.bringToFront().catch(() => undefined);
  }
}

async function logout(page: Page) {
  await page.goto("/dashboard", { waitUntil: "domcontentloaded" }).catch((error: unknown) => {
    if (!(error instanceof Error) || !error.message.includes("net::ERR_ABORTED")) throw error;
  });
  const trigger = page.getByTestId("user-menu-trigger");
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await trigger.click();

  const logoutItem = page.getByTestId("logout");
  await expect(logoutItem).toBeVisible({ timeout: 15_000 });
  await logoutItem.click();

  await expect(page).toHaveURL(/\/auth\/login/);
  const tokenState = await page.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as {
      state?: {
        accessToken?: string;
        refreshToken?: string;
      };
    };
    return persisted.state?.accessToken || persisted.state?.refreshToken ? "set" : "missing";
  });
  expect(tokenState).toBe("missing");
}

function collectCriticalConsoleIssues(page: Page, projectName: string) {
  const issues: ConsoleIssue[] = [];
  page.on("console", (message) => {
    if (!["error", "warning"].includes(message.type())) return;
    const text = message.text();
    // F0-D9: o Chromium não põe a URL no texto de "Failed to load resource"; ela vem na location.
    const resourceUrl = message.location().url ?? "";
    if (isIgnoredConsoleIssue(text, projectName, resourceUrl)) return;
    issues.push({ type: message.type(), text: sanitize(resourceUrl ? `${text} (${sanitizeUrl(resourceUrl)})` : text) });
  });
  page.on("pageerror", (error) => {
    issues.push({ type: "pageerror", text: sanitize(error.message) });
  });
  page.on("requestfailed", (request) => {
    const url = request.url();
    if (!isDz23ApplicationUrl(url)) return;
    const failure = request.failure()?.errorText ?? "failed";
    if (isBrowserNavigationCancellation(failure)) return;
    issues.push({ type: "requestfailed", text: `${request.method()} ${sanitizeUrl(url)} ${failure}` });
  });
  page.on("response", (response) => {
    const url = response.url();
    if (!isDz23ApplicationUrl(url)) return;
    if (response.status() < 500) return;
    issues.push({ type: "http-response", text: `${response.request().method()} ${sanitizeUrl(url)} HTTP ${response.status()}` });
  });
  return issues;
}

function isDz23ApplicationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const apiUrl = new URL(apiBaseUrl);
    return url.origin === apiUrl.origin || url.origin === "https://app.dz23.com.br";
  } catch {
    return false;
  }
}

function assertNoCriticalConsoleIssues(issues: ConsoleIssue[]) {
  expect(issues, "No critical console, page, request or mixed-content issues should appear").toEqual([]);
}

function isIgnoredConsoleIssue(text: string, projectName: string, resourceUrl = "") {
  return (
    isBlockedGoogleIdentityScript(text, resourceUrl)
    ||
    /favicon/i.test(text)
    || /deprecated/i.test(text)
    || /service worker registration blocked by playwright/i.test(text)
    || /failed to load resource: the server responded with a status of (401|403|429)/i.test(text)
    || (
      /^(firefox|webkit)$/u.test(projectName)
      && (
        /\[GSI_LOGGER\]: The given origin is not allowed for the given client ID/iu.test(text)
        || (
          text.includes("accounts.google.com/gsi/")
          && /(?:Feature Policy: Skipping unsupported feature name|Content-Security-Policy: Ignoring|Layout was forced before the page was fully loaded)/iu.test(text)
        )
      )
    )
  );
}

/**
 * F0-D9: a tela de login carrega o script oficial do Google Identity (o botão "Continuar com o
 * Google" só é desenhado por ele). Quando o e2e roda com a rede externa TRAVADA (topologia de
 * produção local: só *.dz23.com.br resolve), esse download falha por DNS e o Chromium registra
 * "Failed to load resource". Só esse erro, só desse recurso e só com a trava declarada
 * (E2E_EXTERNAL_NETWORK_BLOCKED=1) é ignorado; com a rede aberta, qualquer falha dele reprova.
 */
const GOOGLE_IDENTITY_SCRIPT_URL = "https://accounts.google.com/gsi/client";

function isBlockedGoogleIdentityScript(text: string, resourceUrl: string) {
  return process.env.E2E_EXTERNAL_NETWORK_BLOCKED === "1"
    && resourceUrl === GOOGLE_IDENTITY_SCRIPT_URL
    && /^Failed to load resource: net::(?:ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED)$/u.test(text);
}

function isBrowserNavigationCancellation(failure: string) {
  return ["net::ERR_ABORTED", "NS_BINDING_ABORTED", "Load request cancelled"].includes(failure);
}

function sanitize(value: string) {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gu, "Bearer [redacted]")
    .replace(/(accessToken|refreshToken|password|secret|token)["':=\s]+[A-Za-z0-9._~+/=-]+/giu, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[jwt-redacted]");
}

function sanitizeUrl(url: string) {
  const parsed = new URL(url);
  for (const key of [...parsed.searchParams.keys()]) {
    if (/token|secret|password|key|code/iu.test(key)) {
      parsed.searchParams.set(key, "[redacted]");
    }
  }
  return parsed.toString();
}
