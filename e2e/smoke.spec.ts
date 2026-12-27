import { test, expect, type Page, type Request } from "@playwright/test";
import { readFileSync } from "node:fs";
// F1-FIX10: só o tipo no topo. O módulo puxa `@/lib/logger`, que lê `import.meta.env.DEV` ao carregar —
// fora do Vite isso é `undefined` e derrubava o carregamento do arquivo inteiro (e, com ele, o
// `npm run e2e` todo). Carregado só quando um teste de API real faz login.
import type { NormalizedAuthSession } from "../src/services/auth/auth-mappers";
// F0-E1: o prazo do teste grátis vem da matriz comercial (D19: 14 dias), não de um número fixo no teste.
import { TRIAL_DAYS } from "../backend/shared/src/plan-matrix";
import { exigeAlvoExplicito, urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { expectAdminMasterOutsideCommonApp } from "./helpers/admin-master-host";

const email = process.env.E2E_AUTH_EMAIL;
const password = resolvePassword("E2E_AUTH_PASSWORD", "E2E_AUTH_PASSWORD_FILE");
const apiBaseUrl = urlDaApiDoE2E();
const hasRealCredentials = !!email && !!password;
const runPublicSignupSmoke = process.env.E2E_RUN_PUBLIC_SIGNUP === "true";
const runPrivacyErasureSmoke = process.env.E2E_RUN_PRIVACY_ERASURE === "true";
const publicSignupEmail = process.env.E2E_PUBLIC_SIGNUP_EMAIL?.trim().toLowerCase();
const usesLocalFrontend = !process.env.E2E_BASE_URL;
type E2EAuthState = NormalizedAuthSession & { accessToken: string };
let sharedAuthState: E2EAuthState | null = null;

test.use({ trace: "off" });

function resolvePassword(passwordEnvName: string, passwordFileEnvName: string): string {
  const direct = process.env[passwordEnvName];
  if (direct) return direct;
  const file = process.env[passwordFileEnvName];
  return file ? readFileSync(file, "utf8").trim() : "";
}

async function resetBrowserSession(page: Page) {
  await page.context().clearCookies();
  await page.goto("/", { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
  await page.evaluate(() => localStorage.clear()).catch(() => undefined);
  await page.goto("about:blank");
}

async function bridgePublicBillingPlansForLocalFrontend(page: Page) {
  if (!usesLocalFrontend) return;

  // Capture the upstream payload before installing the browser route. Several
  // public navigations request this endpoint; keeping an APIResponse alive in
  // an asynchronous route callback races with page/context teardown.
  const response = await page.request.get(`${apiBaseUrl}/api/billing/plans`, {
    headers: { Accept: "application/json" },
  });
  const status = response.status();
  const body = await response.body();

  await page.route(`${apiBaseUrl}/api/billing/plans`, async (route) => {
    await route.fulfill({
      status,
      contentType: "application/json",
      headers: {
        "access-control-allow-origin": new URL(page.url()).origin,
        "access-control-allow-credentials": "true",
        "cross-origin-resource-policy": "cross-origin",
      },
      body,
    });
  });
}

async function gotoAppRoute(page: Page, path: string, attempts = 2) {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await page.goto(path, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const bodyText = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
      if (!/gateway timeout/i.test(bodyText)) {
        return response;
      }
      lastError = new Error(`Gateway Timeout while loading ${path}`);
    } catch (error) {
      lastError = error;
    }

    if (attempt < attempts) {
      await page.waitForTimeout(2_000);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Unable to load ${path}`);
}

type ServerAuthorization = { effectiveRole?: string | null; permissions?: string[]; user?: { role?: string | null; permissions?: string[] } | null };
let serverAuthorization: ServerAuthorization | null = null;

async function login(page: Page) {
  await resetBrowserSession(page);

  const response = await page.request.post(`${apiBaseUrl}/api/auth/login`, {
    data: { email, password },
    headers: {
      Accept: "application/json",
      Origin: new URL(process.env.E2E_BASE_URL ?? "https://app.dz23.com.br").origin,
    },
  });
  expect(response.status(), "real API login should return HTTP 200").toBe(200);
  const body = (await response.json()) as {
    data?: {
      accessToken?: string;
      sessionId?: string;
      expiresAt?: string;
    };
  };
  expect(body.data?.accessToken).toBeTruthy();
  await expect
    .poll(async () => (await page.context().cookies(apiBaseUrl)).some((cookie) => cookie.httpOnly))
    .toBe(true);
  const { normalizeAuthSession } = await import("../src/services/auth/auth-mappers");
  sharedAuthState = normalizeAuthSession(body.data, email) as E2EAuthState;
  serverAuthorization = body.data as ServerAuthorization;
  await installAuthTokens(page, sharedAuthState);
  await gotoAppRoute(page, "/dashboard");
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  const state = await readAuthState(page);
  expect(await readAccessToken(page)).toBeTruthy();
  expect(state.sessionId).toBeTruthy();
}

async function readAccessToken(_page: Page) {
  return sharedAuthState?.accessToken ?? null;
}

async function readAuthState(page: Page) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await page.evaluate(() => {
        const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as {
          state?: {
            sessionId?: string;
          };
        };

        return {
          sessionId: persisted.state?.sessionId ?? null,
        };
      });
    } catch (error) {
      if (attempt === 2) throw error;
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      await page.waitForTimeout(500);
    }
  }

  return { sessionId: null };
}

// O navegador só guarda permissões da plataforma: as da empresa valem como o servidor as devolveu no login.
async function readAuthorizationState(_page: Page) {
  const state = serverAuthorization ?? {};
  return {
    role: state.user?.role ?? state.effectiveRole ?? null,
    effectiveRole: state.effectiveRole ?? null,
    permissions: Array.from(new Set([...(state.permissions ?? []), ...(state.user?.permissions ?? [])])),
  };
}

function hasEffectivePermission(
  authz: Awaited<ReturnType<typeof readAuthorizationState>>,
  permission: string,
) {
  if (authz.role === "platform_owner" || authz.role === "super_admin" || authz.effectiveRole === "platform_owner") {
    return true;
  }
  return authz.permissions.includes(permission) || authz.permissions.includes("platform.admin");
}

async function installAuthTokens(
  page: Page,
  tokens: E2EAuthState,
) {
  await page.addInitScript((nextTokens) => {
    // Só na primeira carga: repor a sessão do login a cada navegação desfaz a renovação que o app acabou de gravar.
    if (sessionStorage.getItem("dz23.e2e.sessao")) return;
    sessionStorage.setItem("dz23.e2e.sessao", "1");
    localStorage.setItem(
      "dz23.auth",
      JSON.stringify({
        version: 2,
        state: {
          sessionId: nextTokens.sessionId ?? null,
          expiresAt: nextTokens.expiresAt ?? null,
          user: nextTokens.user ?? null,
          tenant: nextTokens.tenant ?? null,
          companies: nextTokens.companies ?? [],
          memberships: nextTokens.memberships ?? [],
          permissions: nextTokens.permissions ?? [],
          effectiveRole: nextTokens.effectiveRole ?? null,
          selectedTenantId: nextTokens.tenant?.workspace.id ?? null,
          selectedCompanyId: nextTokens.tenant?.company.id ?? null,
        },
      }),
    );
  }, tokens);
}

async function writeAuthTokens(
  page: Page,
  tokens: { accessToken: string; sessionId?: string; expiresAt?: string },
) {
  await page.evaluate((nextTokens) => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as {
      state?: Record<string, unknown>;
    };

    localStorage.setItem(
      "dz23.auth",
      JSON.stringify({
        ...persisted,
        version: 2,
        state: {
          ...persisted.state,
          sessionId: nextTokens.sessionId ?? persisted.state?.sessionId ?? null,
          expiresAt: nextTokens.expiresAt ?? persisted.state?.expiresAt ?? null,
        },
      }),
    );
  }, tokens);
}

async function refreshSessionViaApi(page: Page) {
  const state = await readAuthState(page);
  expect(state.sessionId).toBeTruthy();

  const result = await page.evaluate(
    async ({ apiBase, sessionId }) => {
      const response = await fetch(`${apiBase}/api/auth/refresh`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ sessionId }),
      });
      const body = (await response.json()) as {
        data?: {
          accessToken?: string;
          sessionId?: string;
          expiresAt?: string;
        };
      };
      return {
        status: response.status,
        data: body.data ?? null,
      };
    },
    { apiBase: apiBaseUrl, sessionId: state.sessionId },
  );

  expect(result.status).toBe(200);
  expect(result.data?.accessToken).toBeTruthy();
  const nextAuthState = {
    ...sharedAuthState,
    accessToken: result.data!.accessToken!,
    sessionId: result.data!.sessionId ?? state.sessionId!,
    expiresAt: result.data!.expiresAt,
  } as E2EAuthState;
  sharedAuthState = nextAuthState;
  await writeAuthTokens(page, nextAuthState);
}

async function apiStatuses(page: Page) {
  const accessToken = await readAccessToken(page);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await page.evaluate(
        async ({ apiBase, token }) => {
          const headers = {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          };
          const [me, sessions] = await Promise.all([
            fetch(`${apiBase}/api/auth/me`, { headers }),
            fetch(`${apiBase}/api/auth/sessions`, { headers }),
          ]);
          return {
            me: me.status,
            sessions: sessions.status,
            hasToken: !!token,
          };
        },
        { apiBase: apiBaseUrl, token: accessToken },
      );
    } catch (error) {
      if (attempt === 2) throw error;
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      await page.waitForTimeout(500);
    }
  }

  return { me: 0, sessions: 0, hasToken: false };
}

async function setWorkspaceModuleState(page: Page, moduleId: string, enabled: boolean) {
  const accessToken = await readAccessToken(page);
  return page.evaluate(
    async ({ apiBase, token, moduleId: targetModuleId, enabled: nextEnabled }) => {
      const wait = (ms: number) => new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      };
      let lastError: unknown = null;

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const listResponse = await fetch(`${apiBase}/api/modules`, { headers });
          if (!listResponse.ok) {
            return listResponse.status;
          }

          const listBody = (await listResponse.json()) as {
            data?: {
              items?: Array<{
                id?: string;
                recordType?: string;
                moduleId?: string;
                enabled?: boolean;
                settings?: Record<string, unknown>;
              }>;
            };
          };
          const existing = listBody.data?.items?.find(
            (item) => item.recordType === "module_state" && item.moduleId === targetModuleId,
          );
          const body = JSON.stringify({
            recordType: "module_state",
            moduleId: targetModuleId,
            enabled: nextEnabled,
            settings: existing?.settings ?? {},
          });
          const response = existing?.id
            ? await fetch(`${apiBase}/api/modules/${encodeURIComponent(existing.id)}`, {
              method: "PATCH",
              headers,
              body,
            })
            : await fetch(`${apiBase}/api/modules`, {
              method: "POST",
              headers,
              body,
            });
          return response.status;
        } catch (error) {
          lastError = error;
          if (attempt < 3) {
            await wait(750 * attempt);
          }
        }
      }

      throw lastError instanceof Error ? lastError : new Error("Unable to update workspace module state");
    },
    { apiBase: apiBaseUrl, token: accessToken, moduleId, enabled },
  );
}

async function expectBillingPlansExposeEnterpriseLimits(page: Page) {
  // As seis chaves de D18 (PlanLimitKey).
  const expectedLimitKeys = [
    "users",
    "companies",
    "whatsappNumbers",
    "fiscalDocumentsPerMonth",
    "sofiaMessagesPerMonth",
    "storageGb",
  ];
  const result = await page.evaluate(
    async ({ apiBase, expectedKeys }) => {
      const response = await fetch(`${apiBase}/api/billing/plans`, {
        headers: { Accept: "application/json" },
      });
      const body = (await response.json()) as {
        data?: {
          plans?: Array<{
            code?: string;
            limits?: Record<string, unknown>;
          }>;
        };
      };

      return {
        status: response.status,
        plans: body.data?.plans?.map((plan) => ({
          code: plan.code,
          hasAllExpectedLimits: expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(plan.limits ?? {}, key)),
        })) ?? [],
      };
    },
    { apiBase: apiBaseUrl, expectedKeys: expectedLimitKeys },
  );

  expect(result.status).toBe(200);
  expect(result.plans).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "starter", hasAllExpectedLimits: true }),
      expect.objectContaining({ code: "professional", hasAllExpectedLimits: true }),
      expect.objectContaining({ code: "business", hasAllExpectedLimits: true }),
      expect.objectContaining({ code: "enterprise", hasAllExpectedLimits: true }),
    ]),
  );
}

async function meStatusWithToken(page: Page, accessToken: string | null) {
  if (!accessToken) return 401;

  try {
    const response = await fetch(`${apiBaseUrl}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });

    return response.status;
  } catch {
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    return 401;
  }
}

function checkoutSessionRequest(request: Request) {
  return (
    request.url() === `${apiBaseUrl}/api/billing/checkout/session`
    && request.method() === "POST"
  );
}

test.describe("DZ23 real API smoke", () => {
  // Numa pilha local o app redireciona para o host real do Admin Master: a rodada não sai da máquina.
  test.beforeEach(async ({ context, baseURL }) => {
    if (new URL(baseURL ?? "https://app.dz23.com.br").hostname !== "localhost") return;
    await context.route("https://adm.dz23.com.br/**", (route) => route.fulfill({ contentType: "text/html", body: "<label>E-mail <input></label>" }));
  });

  // F1-FIX10: só a tela de login é local; os demais testes falam com a API real e pulam sem alvo explícito.
  test("login page renders without auto-seeded auth", async ({ page }) => {
    await resetBrowserSession(page);
    await gotoAppRoute(page, "/auth/login");
    await expect(page.getByRole("button", { name: /^entrar$/i })).toBeVisible();
    await expect(page).toHaveURL(/\/auth\/login/);
  });

  test("public self-service entry points expose safe Starter and paid checkout paths", async ({ page }) => {
    exigeAlvoExplicito();
    await resetBrowserSession(page);
    await bridgePublicBillingPlansForLocalFrontend(page);
    await gotoAppRoute(page, "/");
    await expect(page.locator("body")).toContainText(new RegExp(`testar gr[áa]tis por ${TRIAL_DAYS} dias`, "i"));
    await expect(
      page.getByRole("link", { name: new RegExp(`testar gr[áa]tis por ${TRIAL_DAYS} dias`, "i") }).first(),
    ).toHaveAttribute("href", "/checkout?plan=starter&cycle=monthly");
    await expect(
      page.getByRole("link", { name: /^assinar plano controle$/i }),
    ).toHaveAttribute("href", "/checkout?plan=professional&cycle=monthly");

    // F1-B5: /precos é o canônico de preços (página própria); /pricing redireciona para ela.
    await gotoAppRoute(page, "/pricing");
    await expect(page).toHaveURL(/\/precos$/);
    await expect(page.getByRole("heading", { level: 1, name: /planos e pre[çc]os/i })).toBeVisible();
    await expect(page.getByRole("heading", { name: /comece gr[áa]tis\. evolua quando precisar/i })).toBeVisible();

    // F0-E1 (D19, D6b): plano com preço publicado tem checkout automático com teste grátis de TRIAL_DAYS dias, sem
    // cartão; o preço vem da API (A01), então o teste não fixa valor.
    // F0-D9 (auditoria Codex da E1): o nome de cada plano volta a ser conferido no título.
    for (const [plan, nome] of [["starter", "Essencial"], ["professional", "Controle"], ["business", "Avançado"]] as const) {
      await gotoAppRoute(page, `/checkout?plan=${plan}&cycle=monthly`);
      await expect(page.getByRole("heading", { name: new RegExp(`^teste o ${nome} com ${TRIAL_DAYS} dias gr[áa]tis$`, "i") })).toBeVisible();
      await expect(page.locator("body")).toContainText(/sem cart[ãa]o para come[çc]ar\. depois do teste, o plano custa .+ por ciclo mensal/i);
      await expect(page.getByRole("button", { name: /come[çc]ar teste gr[áa]tis/i })).toBeVisible();
    }

    // O Performance (chave enterprise) sem preço publicado cai no atendimento comercial, sem botão de pagamento.
    await gotoAppRoute(page, "/checkout?plan=enterprise&cycle=monthly");
    await expect(page.getByRole("heading", { name: /vamos preparar seu plano performance/i })).toBeVisible();
    await expect(page.locator("body")).toContainText(/exige dimensionamento de usu[áa]rios, integra[çc][õo]es, implanta[çc][ãa]o e sla/i);
    await expect(page.getByRole("link", { name: /falar com especialista/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /ir para pagamento|come[çc]ar teste gr[áa]tis/i })).toHaveCount(0);

    await gotoAppRoute(page, "/checkout/success?plan=professional&cycle=monthly");
    await expect(page.getByRole("heading", { name: /pagamento recebido/i })).toBeVisible();

    await gotoAppRoute(page, "/checkout/cancel");
    await expect(page.getByRole("heading", { name: /checkout cancelado/i })).toBeVisible();

    await gotoAppRoute(page, "/auth/register");
    await expect(page.locator("body")).toContainText(new RegExp(`teste qualquer plano por ${TRIAL_DAYS} dias gr[áa]tis, sem cart[ãa]o`, "i"));
    await expect(page.getByRole("link", { name: /essencial/i })).toHaveAttribute("href", "/checkout?plan=starter&cycle=monthly");
    const registerWidths = await page.evaluate(() => ({
      viewport: window.innerWidth,
      content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    }));
    expect(registerWidths.content).toBeLessThanOrEqual(registerWidths.viewport);
  });

  test("public Starter trial creates a real checkout without sales contact", async ({ page }) => {
    exigeAlvoExplicito();
    test.skip(!runPublicSignupSmoke, "Set E2E_RUN_PUBLIC_SIGNUP=true to create a real public Starter checkout session.");

    if (!publicSignupEmail || !/^e2e\+[a-z0-9-]+@dz23\.com\.br$/u.test(publicSignupEmail)) {
      throw new Error("E2E_PUBLIC_SIGNUP_EMAIL must be a cleanup-safe e2e+...@dz23.com.br address.");
    }

    await resetBrowserSession(page);
    await gotoAppRoute(page, "/checkout?plan=starter&cycle=monthly");
    // F0-D9 (auditoria Codex da E1): teste grátis de TRIAL_DAYS dias e sem cartão (D19).
    await expect(page.getByRole("heading", { name: new RegExp(`^teste o starter com ${TRIAL_DAYS} dias gr[áa]tis$`, "i") })).toBeVisible();
    await expect(page.locator("body")).toContainText(/sem cart[ãa]o para come[çc]ar/i);
    await expect(page.locator("body")).not.toContainText(/cadastre o cart[ãa]o|cart[ãa]o de cr[ée]dito/i);
    await expect(page.locator("body")).not.toContainText(/falar com vendas|ativar com vendas|falar com vendedor|contato comercial/i);

    const suffix = Date.now();
    await page.getByLabel(/seu nome/i).fill(`DZ23 E2E Starter ${suffix}`);
    await page.getByLabel(/e-mail de acesso/i).fill(publicSignupEmail);
    await page.getByLabel(/nome da empresa/i).fill(`DZ23 Starter E2E ${suffix}`);
    await page.getByLabel(/telefone/i).fill("+55 61 98100-3000");
    await page.getByRole("checkbox", { name: /termos de uso/i }).check();
    await page.getByRole("checkbox", { name: /política de privacidade/i }).check();

    const checkoutResponsePromise = page.waitForResponse(
      (response) => response.url() === `${apiBaseUrl}/api/billing/checkout/public-session`,
      { timeout: 30_000 },
    );
    await page.getByRole("button", { name: /contratar agora, sem teste/i }).click({ noWaitAfter: true });
    const checkoutResponse = await checkoutResponsePromise;

    expect(checkoutResponse.status()).toBe(200);
    await expect.poll(() => page.url(), { timeout: 30_000 }).toMatch(/^https:\/\/checkout\.stripe\.com(?:\/|$)/u);
  });

  test("authenticated login, API session checks, guarded routes and logout", async ({ page }) => {
    exigeAlvoExplicito();
    test.skip(!hasRealCredentials, "Set E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD to run real staging auth smoke.");

    await login(page);
    await expect(page.getByRole("main")).toBeVisible();

    const result = await apiStatuses(page);

    expect(result.hasToken).toBe(true);
    expect(result.me).toBe(200);
    expect(result.sessions).toBe(200);

    await refreshSessionViaApi(page);
    const refreshedResult = await apiStatuses(page);
    expect(refreshedResult).toMatchObject({ hasToken: true, me: 200, sessions: 200 });

    // ADM-SEP: as telas da plataforma moram no host do Admin Master; o app comum só redireciona.
    const adminRoutes: Array<[string, string]> = [
      ["/dashboard/administracao/visao-geral", "/visao-geral"],
      ["/dashboard/administracao/empresas", "/empresas"],
      ["/dashboard/administracao/usuarios", "/usuarios"],
      ["/dashboard/administracao/planos", "/planos"],
    ];

    for (const [path, adminPath] of adminRoutes) {
      await page.goto(path);
      await expectAdminMasterOutsideCommonApp(page, adminPath);
      await expect(page.locator("text=/mock auth|supabase auth/i")).toHaveCount(0);
    }
    await page.goto("/dashboard");

    const routes: Array<[string, RegExp]> = [
      ["/dashboard/sofia", /sofia/i],
    ];

    for (const [path, marker] of routes) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(path.replace("/", "\\/")));
      await expect(page.getByRole("main")).toContainText(marker);
      await expect(page.locator("text=/mock auth|supabase auth/i")).toHaveCount(0);
    }

    expect(await readAccessToken(page)).toBeTruthy();
  });

  test("privacy settings creates and cancels an erasure request", async ({ page }) => {
    exigeAlvoExplicito();
    test.skip(!runPrivacyErasureSmoke, "Set E2E_RUN_PRIVACY_ERASURE=true only for a cleanup-safe operational account.");
    test.skip(!hasRealCredentials, "Set E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD to run the privacy erasure smoke.");

    await login(page);
    await gotoAppRoute(page, "/dashboard/configuracoes?section=privacidade");
    await expect(page.getByRole("heading", { name: /configurações/i })).toBeVisible();
    await expect(page.getByText("Exclusão de dados", { exact: true })).toBeVisible();
    await expect(page.getByText("Solicitação em revisão", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: /solicitar exclusão/i }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByRole("button", { name: /confirmar solicitação/i }).click();
    await expect(page.getByText("Solicitação em revisão", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: /cancelar solicitação/i }).click();
    await expect(page.getByText("Solicitação em revisão", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /solicitar exclusão/i })).toBeVisible();
  });

  test("real billing license dashboard, checkout redirect and controlled portal state", async ({ page }) => {
    exigeAlvoExplicito();
    test.skip(!hasRealCredentials, "Set E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD to run real billing smoke.");

    await login(page);
    await expect(page.getByRole("main")).toBeVisible();

    const authResult = await apiStatuses(page);
    expect(authResult).toMatchObject({ hasToken: true, me: 200, sessions: 200 });
    await refreshSessionViaApi(page);

    await page.goto("/planos");
    await expect(page).toHaveURL(/\/planos/);
    await expect(page.getByRole("heading", { name: /cresca com o plano certo/i })).toBeVisible();
    await expect(page.locator("body")).toContainText(/licenca atual/i);
    await expect(page.locator("body")).toContainText(/armazenamento \(gb\)/i);
    await expect(page.locator("body")).toContainText(/recursos habilitados/i);
    await expect(page.locator("body")).toContainText(/recursos bloqueados/i);
    await expectBillingPlansExposeEnterpriseLimits(page);

    const plansResponse = await page.request.get(`${apiBaseUrl}/api/billing/plans`);
    expect(plansResponse.status()).toBe(200);
    const plansBody = await plansResponse.json() as {
      data?: { plans?: Array<{ code?: string; checkout?: { environment?: string } }> };
    };
    const checkoutEnvironment = plansBody.data?.plans
      ?.find((plan) => plan.code === "professional")?.checkout?.environment;

    const authz = await readAuthorizationState(page);
    const canManageBilling = hasEffectivePermission(authz, "billing:manage");
    const portalButton = page.getByRole("button", { name: /portal de cobranca/i });
    if (canManageBilling && checkoutEnvironment !== "test") {
      expect(["live", "unknown", undefined]).toContain(checkoutEnvironment);
      await expect(portalButton).toBeVisible();
      await page.goto("/checkout?plan=professional&cycle=monthly");
      await expect(page.getByRole("button", { name: /confirmar e ir para pagamento/i })).toBeVisible();
      await page.goto("/dashboard");
      expect(await readAccessToken(page)).toBeTruthy();
      return;
    }
    if (canManageBilling) {
      const portalPromise = page.waitForResponse(
        (response) => response.url() === `${apiBaseUrl}/api/billing/portal/session`,
        { timeout: 20_000 },
      );
      await expect(portalButton, "quem pode gerir a assinatura precisa ver o portal").toBeVisible();
      await portalButton.click();
      const portalResponse = await portalPromise;
      expect([200, 400, 404, 409]).toContain(portalResponse.status());
      if (portalResponse.status() !== 200) {
        await expect(page.locator("body")).toContainText(/portal ainda indisponivel|nao foi possivel abrir/i);
      }
    } else {
      await expect(portalButton).toHaveCount(0);
      await expect(page.locator("body")).toContainText(/portal de cobranca disponivel apenas para administradores de billing/i);
      await page.goto("/checkout?plan=professional&cycle=monthly");
      const checkoutRequestPromise = page.waitForRequest(checkoutSessionRequest, { timeout: 20_000 });
      const checkoutResponsePromise = page.waitForResponse(
        (response) => response.url() === `${apiBaseUrl}/api/billing/checkout/session`,
        { timeout: 20_000 },
      );
      await page.getByRole("button", { name: /confirmar e ir para pagamento/i }).click();
      const checkoutRequest = await checkoutRequestPromise;
      const payload = checkoutRequest.postDataJSON() as {
        tenantId?: string;
        companyId?: string;
        planCode?: string;
        interval?: string;
      };
      expect(payload.tenantId).toBeTruthy();
      expect(payload.companyId).toBeTruthy();
      expect(payload.planCode).toBe("professional");
      expect(payload.interval).toBe("monthly");
      const checkoutResponse = await checkoutResponsePromise;
      expect(checkoutResponse.status()).toBe(403);
      await page.goto("/dashboard");
      expect(await readAccessToken(page)).toBeTruthy();
      return;
    }

    await page.goto("/checkout?plan=professional&cycle=monthly");
    const expectedCheckoutOrigin = new URL(page.url()).origin;
    const checkoutRequestPromise = page.waitForRequest(checkoutSessionRequest, { timeout: 20_000 });
    const checkoutResponsePromise = page.waitForResponse(
      (response) => response.url() === `${apiBaseUrl}/api/billing/checkout/session`,
      { timeout: 20_000 },
    );
    await page.getByRole("button", { name: /confirmar e ir para pagamento/i }).click();

    const checkoutRequest = await checkoutRequestPromise;
    const payload = checkoutRequest.postDataJSON() as {
      tenantId?: string;
      companyId?: string;
      planCode?: string;
      interval?: string;
      successUrl?: string;
      cancelUrl?: string;
    };
    expect(payload.tenantId).toBeTruthy();
    expect(payload.companyId).toBeTruthy();
    expect(payload.planCode).toBe("professional");
    expect(payload.interval).toBe("monthly");
    expect(payload.successUrl).toContain(`${expectedCheckoutOrigin}/checkout/success`);
    expect(payload.cancelUrl).toContain(`${expectedCheckoutOrigin}/checkout/cancel`);

    const checkoutResponse = await checkoutResponsePromise;
    expect(checkoutResponse.status()).toBe(200);
    // Numa pilha local quem recebe o pagamento é o simulador, que abre a própria página em localhost, noutra porta.
    const noSimulador = (url: string) =>
      new URL(url).hostname === "localhost" && new URL(url).origin !== expectedCheckoutOrigin && /^\/checkout\/[^/]+$/.test(new URL(url).pathname);
    const noStripe = (url: string) => /^https:\/\/checkout\.stripe\.com(?:\/|$)/.test(url);
    const deVolta = (url: string) => /\/checkout\/(?:success|cancel)(?:[/?#]|$)/.test(url);
    await expect.poll(() => noStripe(page.url()) || deVolta(page.url()) || noSimulador(page.url()), { timeout: 30_000 }).toBe(true);
    if (noSimulador(page.url())) {
      await expect(page.locator("body")).toContainText(/pagamento de teste \(local\)/i);
    } else if (!noStripe(page.url())) {
      await expect(page.locator("body")).toContainText(/powered by stripe|subscribe to dz23/i);
    }

    await page.goto("/dashboard");
    expect(await readAccessToken(page)).toBeTruthy();
  });

  test("module activation persists through the backend and gates the route", async ({ page }) => {
    exigeAlvoExplicito();
    test.skip(!hasRealCredentials, "Set E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD to run real module activation smoke.");

    await login(page);
    await expect(page.getByRole("main")).toBeVisible();

    await expect(await setWorkspaceModuleState(page, "pos", false)).toBeLessThan(300);
    // O PDV é o módulo cuja tela mostra o bloqueio quando a empresa o desliga (ModuleOffGate).
    await page.goto("/dashboard/caixa");
    await expect(page.getByRole("heading", { name: /módulo não instalado/i })).toBeVisible();

    await expect(await setWorkspaceModuleState(page, "pos", true)).toBeLessThan(300);
    await page.reload();
    await expect(page).toHaveURL(/\/dashboard\/caixa/);
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.getByRole("heading", { name: /módulo não instalado/i })).toHaveCount(0);

    await page.goto("/dashboard");
    const tokenBeforeLogout = await readAccessToken(page);
    expect(tokenBeforeLogout).toBeTruthy();
    await page.getByTestId("user-menu-trigger").click();
    await page.getByTestId("logout").click();
    await expect(page).toHaveURL(/\/auth\/login/);
    sharedAuthState = null;
    const statusAfterLogout = await meStatusWithToken(page, tokenBeforeLogout);
    expect([401, 429]).toContain(statusAfterLogout);
  });
});
