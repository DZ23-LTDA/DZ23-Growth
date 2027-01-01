import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { skipAccessKeyInvite } from "./helpers/access-key-invite";

const apiBaseUrl = urlDaApiDoE2E();
const completedAt = "2026-07-25T15:30:00.000Z";
const emptyCollectionPaths = new Set([
  "/api/modules",
  "/api/whatsapp",
  "/api/tasks",
  "/api/contacts",
  "/api/products",
  "/api/deals",
]);

const homeLandingPaths = new Map<string, unknown>([
  ["/api/onboarding/missions", { missions: [], dismissed: false }],
  ["/api/integration-connections", []],
  ["/api/whatsapp/status", { connected: false }],
  ["/api/observability/sofia", {}],
  ["/api/dashboard/summary", {}],
]);

type ApiState = {
  onboardingRequired: boolean;
  planCalls: number;
  reviewCalls: number;
  completionCalls: number;
  checkoutCalls: number;
  unexpectedRequests: string[];
  cnpjLookups: string[];
  totpStatusCalls: number;
  settingsPatches: Array<Record<string, unknown>>;
  lookupMode: "found" | "not_found" | "timeout";
};

const deploymentPlan = {
  id: "dp_1234567890abcdef12345678",
  rulesVersion: "2026-10-09",
  status: "DRAFT",
  inputHash: "e2e-input-hash",
  industryPack: {
    id: "retail",
    version: "2.0.0",
    familyName: "Varejo especializado",
    variationName: "Loja e varejo",
  },
  recommendedModules: ["contacts", "crm", "products", "tasks", "whatsapp"],
  requiredModules: ["contacts", "products"],
  optionalModules: ["crm", "tasks", "whatsapp"],
  dependencies: {},
  defaultRoles: ["company_owner"],
  menuComposition: ["contacts", "products"],
  dashboardComposition: ["contacts", "products"],
  automations: [],
  recommendedIntegrations: ["whatsapp-provider"],
  configurationSteps: ["company-profile", "connect:whatsapp-provider"],
  sofiaKnowledge: [],
  sofiaTools: [],
} as const;

const authData = (onboardingRequired: boolean) => ({
  accessToken: "e2e-access-token",
  refreshToken: "e2e-refresh-token",
  sessionId: "e2e-session",
  expiresAt: "2030-01-01T00:00:00.000Z",
  onboardingRequired,
  nextRoute: onboardingRequired ? "/onboarding" : null,
  effectiveRole: "tenant_owner",
  user: {
    id: "owner-e2e",
    email: "owner-e2e@example.com",
    name: "Owner E2E",
    role: "tenant_owner",
    status: "active",
  },
  companies: [{
    companyId: "company-e2e",
    name: "Empresa E2E",
    slug: "empresa-e2e",
    planCode: "starter",
  }],
  memberships: [{
    id: "membership-e2e",
    companyId: "company-e2e",
    workspaceId: "workspace-e2e",
    role: "company_owner",
  }],
});

test.describe("mandatory first-login onboarding", () => {
  test("creates the first-access password and redirects to login without checkout", async ({ page }, testInfo) => {
    const state = newApiState();
    let setupPayload: unknown;
    await mockApi(page, state, {
      onSetup: (payload) => {
        setupPayload = payload;
      },
    });

    await page.goto("/onboarding/first-login?token=setup-token-e2e", { waitUntil: "domcontentloaded" });
    await expectNoHorizontalOverflow(page);
    await attachScreenshot(page, testInfo, "first-login");
    await page.getByLabel("Nova senha").fill("FirstAccess#2026");
    await page.getByLabel("Confirmar senha").fill("FirstAccess#2026");
    await page.getByRole("button", { name: "Criar senha e continuar" }).click();

    await expect(page).toHaveURL(/\/auth\/login$/);
    expect(setupPayload).toEqual({
      token: "setup-token-e2e",
      password: "FirstAccess#2026",
    });
    expect(state.checkoutCalls).toBe(0);
    expect(state.totpStatusCalls).toBe(0);
    expect(state.unexpectedRequests).toEqual([]);
  });

  test("login and protected-route guard force an incomplete owner into onboarding", async ({ page }, testInfo) => {
    const state = newApiState();
    await mockApi(page, state);

    await page.goto("/auth/login?redirect=%2Fdashboard", { waitUntil: "domcontentloaded" });
    await page.getByLabel("E-mail").fill("owner-e2e@example.com");
    await page.locator("input#password").fill("FirstAccess#2026");
    await page.getByRole("button", { name: /^entrar$/i }).click();

    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(page.getByText("Configuração obrigatória do primeiro acesso")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await attachScreenshot(page, testInfo, "required-onboarding");
    await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/onboarding$/);
    expect(state.checkoutCalls).toBe(0);
    expect(state.totpStatusCalls).toBe(0);
    expect(state.unexpectedRequests).toEqual([]);
  });

  test("F1-F1: CNPJ com CNAE 4712 sugere Comércio · Minimercado, confirma e conclui de forma idempotente", async ({ page }, testInfo) => {
    const state = newApiState();
    await mockApi(page, state);
    await installAuthenticatedSession(page, true);

    await page.goto("/onboarding", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Configuração obrigatória do primeiro acesso")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sua empresa" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByLabel("CNPJ", { exact: true }).fill("11.222.333/0001-81");
    await page.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
    await expect(page.getByLabel("Razão social")).toHaveValue("Mercadinho Bom Preço Ltda");
    await expect(page.getByText("Regime sugerido: Simples Nacional — confirme com seu contador")).toBeVisible();
    await attachScreenshot(page, testInfo, "f1-sua-empresa");
    await page.getByRole("button", { name: "Continuar" }).click();

    await expect(page.getByRole("heading", { name: "Seu ramo" })).toBeVisible();
    await expect(page.getByRole("region", { name: /Sugestão para a sua empresa/ }))
      .toContainText("Sugerimos Comércio · Minimercado porque o CNAE principal é 4712-1/00");
    await expect(page.getByRole("heading", { name: "Como fica para Comércio" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await attachScreenshot(page, testInfo, "f1-seu-ramo");
    await page.getByRole("button", { name: "Confirmar" }).click();
    await expect(page.getByRole("heading", { name: "Pronto" })).toBeVisible();
    await page.getByRole("button", { name: "Concluir e ir para o Início" }).click();
    await skipAccessKeyInvite(page);

    await expect(page).toHaveURL(/\/dashboard$/);
    await expectNoErrorBoundary(page);
    await expect(page.getByRole("region", { name: "Proteção da conta" })).toBeVisible();
    await attachScreenshot(page, testInfo, "f1-inicio");
    expect(state.cnpjLookups).toEqual(["11222333000181"]);
    expect(state.settingsPatches).toHaveLength(1);
    expect(state.settingsPatches[0]).toMatchObject({
      cnpj: "11.222.333/0001-81",
      businessBranch: "comercio",
      businessSubtype: "alimentacao_varejo",
      branchSource: "cnae",
    });
    expect(state.completionCalls).toBe(1);
    expect(state.planCalls).toBe(1);
    expect(state.reviewCalls).toBe(1);
    const repeated = await page.evaluate(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/onboarding/operational/complete`, {
        method: "POST",
        headers: {
          Authorization: "Bearer e2e-access-token",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      return { status: response.status, body: await response.json() };
    }, apiBaseUrl);

    expect(repeated).toEqual({
      status: 200,
      body: {
        success: true,
        data: {
          completed: true,
          completedAt,
          onboardingRequired: false,
          nextRoute: null,
          activationStatus: "profile_complete",
          activatedModules: ["CRM", "Produtos"],
        },
      },
    });
    expect(state.completionCalls).toBe(2);
    // F2-FIX4: o navegador guarda só o mínimo para reabrir a sessão; o estado do onboarding vem do /me.
    expect(await page.evaluate(() => {
      const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as { state?: Record<string, unknown> };
      return Object.keys(persisted.state ?? {}).filter((key) => !["sessionId", "selectedTenantId", "selectedCompanyId"].includes(key));
    })).toEqual([]);
    await expect(page).not.toHaveURL(/\/onboarding/);
    expect(state.checkoutCalls).toBe(0);
    expect(state.totpStatusCalls).toBe(1);
    expect(state.unexpectedRequests).toEqual([]);
  });

  // Risco 4 do plano: CNPJ que a base pública não conhece (alfanumérico novo, recém-aberto) e
  // provedor fora do ar. O cadastro segue em modo manual, com mensagem clara e ramo escolhido na mão.
  for (const scenario of [
    { name: "CNPJ alfanumérico desconhecido (404)", cnpj: "12.ABC.345/01DE-35", lookup: "not_found" as const, message: /Preencha os dados/ },
    { name: "provedor fora do ar (504)", cnpj: "11.222.333/0001-81", lookup: "timeout" as const, message: /demorou para responder/ },
  ]) {
    test(`F1-F1: ${scenario.name} segue no modo manual sem travar`, async ({ page }, testInfo) => {
      const state = newApiState();
      state.lookupMode = scenario.lookup;
      await mockApi(page, state);
      await installAuthenticatedSession(page, true);

      await page.goto("/onboarding", { waitUntil: "domcontentloaded" });
      await page.getByLabel("CNPJ", { exact: true }).fill(scenario.cnpj);
      await page.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
      await expect(page.getByRole("status", { name: "Situação da consulta do CNPJ" })).toContainText(scenario.message);
      await expect(page.getByLabel("CNPJ", { exact: true })).toBeEditable();
      await page.getByLabel("Nome da empresa *").fill("Empresa Nova");
      await page.getByRole("button", { name: "Continuar" }).click();

      await expect(page.getByText(/Não conseguimos sugerir um ramo/)).toBeVisible();
      await page.getByRole("radio", { name: "Serviços", exact: true }).check();
      await page.getByRole("radio", { name: "Serviços profissionais" }).check();
      await expect(page.getByRole("heading", { name: "Como fica para Serviços" })).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await attachScreenshot(page, testInfo, `f1-manual-${scenario.lookup}`);
      await page.getByRole("button", { name: "Continuar" }).click();
      await page.getByRole("button", { name: "Concluir e ir para o Início" }).click();
      await skipAccessKeyInvite(page);

      await expect(page).toHaveURL(/\/dashboard$/);
      expect(state.cnpjLookups).toHaveLength(1);
      expect(state.settingsPatches[0]).toMatchObject({
        businessBranch: "servicos",
        businessSubtype: "servicos_profissionais",
        branchSource: "manual",
      });
      expect(state.completionCalls).toBe(1);
      await expect.poll(() => state.totpStatusCalls).toBe(1);
      expect(state.unexpectedRequests).toEqual([]);
    });
  }

  test("F1-F1: sem CNPJ não consulta a base e escolhe o ramo na mão", async ({ page }) => {
    const state = newApiState();
    await mockApi(page, state);
    await installAuthenticatedSession(page, true);

    await page.goto("/onboarding", { waitUntil: "domcontentloaded" });
    await page.getByLabel("Ainda não tenho CNPJ / sou pessoa física").check();
    await page.getByLabel("Nome da empresa *").fill("Maria Doces");
    await page.getByRole("button", { name: "Continuar" }).click();
    await page.getByRole("radio", { name: "Comércio", exact: true }).check();
    await page.getByRole("button", { name: "Continuar" }).click();
    await page.getByRole("button", { name: "Concluir e ir para o Início" }).click();
    await skipAccessKeyInvite(page);

    await expect(page).toHaveURL(/\/dashboard$/);
    expect(state.cnpjLookups).toEqual([]);
    expect(state.settingsPatches[0]).toMatchObject({ businessBranch: "comercio", branchSource: "manual" });
    expect(state.settingsPatches[0]).not.toHaveProperty("cnpj");
    await expect.poll(() => state.totpStatusCalls).toBe(1);
    expect(state.unexpectedRequests).toEqual([]);
  });
});

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(async () => page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth <= root.clientWidth + 1;
  })).toBe(true);
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  if (testInfo.project.name !== "chromium") return;
  await testInfo.attach(name, {
    body: await page.screenshot({ fullPage: true, animations: "disabled" }),
    contentType: "image/png",
  });
}

async function expectNoErrorBoundary(page: Page) {
  await expect(page.getByRole("heading", { name: "Algo deu errado" })).toHaveCount(0);
}

function newApiState(): ApiState {
  return {
    onboardingRequired: true,
    planCalls: 0,
    reviewCalls: 0,
    completionCalls: 0,
    checkoutCalls: 0,
    unexpectedRequests: [],
    cnpjLookups: [],
    totpStatusCalls: 0,
    settingsPatches: [],
    lookupMode: "found",
  };
}

async function mockApi(
  page: Page,
  state: ApiState,
  callbacks: { onSetup?: (payload: unknown) => void } = {},
) {
  await page.route(`${apiBaseUrl}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;

    if (path.includes("/billing/checkout")) state.checkoutCalls += 1;
    if (path === "/api/onboarding/complete" && request.method() === "POST") {
      callbacks.onSetup?.(request.postDataJSON());
      return json(route, 200, { completed: true, loginUrl: "/auth/login" });
    }
    if (path === "/api/auth/login" && request.method() === "POST") {
      return json(route, 200, authData(state.onboardingRequired));
    }
    if (path === "/api/auth/google/config" && request.method() === "GET") {
      return json(route, 200, { enabled: false, clientId: null });
    }
    if (path === "/api/auth/refresh" && request.method() === "POST") {
      return json(route, 200, {
        accessToken: "e2e-access-token-refreshed",
        sessionId: "e2e-session",
        expiresAt: "2030-01-01T00:00:00.000Z",
        onboardingRequired: state.onboardingRequired,
        nextRoute: state.onboardingRequired ? "/onboarding" : null,
      });
    }
    if (path === "/api/auth/me" && request.method() === "GET") {
      return json(route, 200, authData(state.onboardingRequired));
    }
    if (path === "/api/onboarding/operational/plan" && request.method() === "POST") {
      state.planCalls += 1;
      return json(route, 200, deploymentPlan);
    }
    if (path === "/api/onboarding/operational/plan/review" && request.method() === "POST") {
      state.reviewCalls += 1;
      return json(route, 200, deploymentPlan);
    }
    if (path === "/api/onboarding/operational/complete" && request.method() === "POST") {
      state.completionCalls += 1;
      state.onboardingRequired = false;
      return json(route, 200, {
        completed: true,
        completedAt,
        onboardingRequired: false,
        nextRoute: null,
        activationStatus: "profile_complete",
        activatedModules: ["CRM", "Produtos"],
      });
    }
    // F1-F1: consulta de CNPJ pelo backend (F1-A3) e ramo gravado nas configurações (F1-A4).
    const cnpjMatch = /^\/api\/lookups\/cnpj\/([0-9A-Z]{14})$/u.exec(path);
    if (cnpjMatch && request.method() === "GET") {
      state.cnpjLookups.push(cnpjMatch[1]);
      if (state.lookupMode === "not_found") {
        return jsonError(route, 404, "CNPJ_NOT_FOUND", "Não encontramos este CNPJ na base pública. Preencha os dados.");
      }
      if (state.lookupMode === "timeout") {
        return jsonError(route, 504, "CNPJ_PROVIDER_TIMEOUT", "A base pública de CNPJ demorou para responder. Preencha os dados.");
      }
      return json(route, 200, cnpjLookupFixture(cnpjMatch[1]));
    }
    if (/^\/api\/companies\/[^/]+\/settings$/u.test(path) && request.method() === "GET") {
      return json(route, 200, { tenantId: "workspace-e2e", companyId: "company-e2e", ...(state.settingsPatches.at(-1) ?? {}) });
    }
    if (/^\/api\/companies\/[^/]+\/settings$/u.test(path) && request.method() === "PATCH") {
      state.settingsPatches.push(request.postDataJSON() as Record<string, unknown>);
      return json(route, 200, { tenantId: "workspace-e2e", companyId: "company-e2e", ...(state.settingsPatches.at(-1) ?? {}) });
    }
    if (path === "/api/workspace" && request.method() === "GET") {
      return json(route, 200, { favorites: [], recents: [], preferences: {} });
    }
    if (path === "/api/workspace/preferences" && request.method() === "PUT") {
      return json(route, 200, {});
    }
    if (path === "/api/billing/plans" && request.method() === "GET") {
      return json(route, 200, { plans: [] });
    }
    const license = { allowed: true, status: "active", reasonCode: "E2E_ACTIVE", planCode: "starter" };
    if (path === "/api/license/status" && request.method() === "GET") {
      return json(route, 200, license);
    }
    if (path === "/api/license/features" && request.method() === "GET") {
      return json(route, 200, { features: [] });
    }
    if (path === "/api/license/limits" && request.method() === "GET") {
      return json(route, 200, { allowed: true, limits: {}, license, reasonCode: "E2E_ACTIVE" });
    }
    if (emptyCollectionPaths.has(path) && request.method() === "GET") {
      return json(route, 200, []);
    }
    // O Início, já com o primeiro acesso concluído, pergunta a situação do segundo fator (contrato de
    // GET /api/auth/totp/status). Antes disso a consulta continua contando como inesperada.
    if (path === "/api/auth/totp/status" && request.method() === "GET" && !state.onboardingRequired) {
      state.totpStatusCalls += 1;
      return json(route, 200, { enabled: false, pendingSetup: false, recoveryCodesRemaining: 0, reauthentication: "password" });
    }
    // Idem para o painel de primeiros passos do Início: situação dos dados de demonstração (contrato de GET /api/demo-data).
    if (path === "/api/demo-data" && request.method() === "GET" && !state.onboardingRequired) {
      return json(route, 200, { loaded: false, records: 0, canManage: true });
    }
    // Tela inicial depois do onboarding: quando o CI é rápido, ela carrega antes do fim do teste.
    // São leituras esperadas do caminho normal (não do onboarding); respondem vazio e não contam
    // como inesperadas. Qualquer outra rota continua falhando o teste.
    if (homeLandingPaths.has(path) && request.method() === "GET") {
      return json(route, 200, homeLandingPaths.get(path));
    }
    if (/^\/api\/companies\/[^/]+(?:\/settings)?$/u.test(path) && request.method() === "PATCH") {
      return json(route, 200, {});
    }
    state.unexpectedRequests.push(`${request.method()} ${path}`);
    return json(route, 501, { code: "E2E_UNEXPECTED_REQUEST" });
  });
}

async function jsonError(route: Route, status: number, code: string, message: string) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify({ success: false, data: null, error: { code, message } }),
  });
}

function cnpjLookupFixture(cnpj: string) {
  return {
    cnpj,
    legalName: "Mercadinho Bom Preço Ltda",
    tradeName: "Mercadinho Bom Preço",
    status: "ATIVA",
    cnaePrimary: { code: "4712100", description: "Comércio varejista de mercadorias em geral - minimercados" },
    cnaeSecondary: [],
    legalNature: "Sociedade Empresária Limitada",
    taxRegimeHint: "simples",
    address: { street: "Rua das Flores", number: "100", district: "Centro", city: "São Paulo", cityIbge: "3550308", state: "SP", postalCode: "01001000" },
    phone: "1133334444",
    branchSuggestion: {
      branch: "comercio",
      subtype: "alimentacao_varejo",
      confidence: "alta",
      reason: "CNAE 4712-1/00 — comércio varejista de alimentos",
    },
  };
}

async function json(route: Route, status: number, data: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify({ success: status < 400, data }),
  });
}

async function installAuthenticatedSession(page: Page, onboardingRequired: boolean) {
  await page.addInitScript(({ session, required }) => {
    const { accessToken: _accessToken, refreshToken: _refreshToken, ...persistedSession } = session;
    void _accessToken;
    void _refreshToken;
    localStorage.setItem("dz23.auth", JSON.stringify({
      state: {
        ...persistedSession,
        selectedTenantId: "workspace-e2e",
        selectedCompanyId: "company-e2e",
        onboardingRequired: required,
        nextRoute: required ? "/onboarding" : null,
      },
      version: 2,
    }));
  }, {
    session: authData(onboardingRequired),
    required: onboardingRequired,
  });
}
