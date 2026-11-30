import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";

const apiBaseUrl = process.env.VITE_API_URL ?? "https://api.dz23.com.br";
const completedAt = "2026-07-25T15:30:00.000Z";
const emptyCollectionPaths = new Set([
  "/api/modules",
  "/api/whatsapp",
  "/api/tasks",
  "/api/contacts",
  "/api/products",
  "/api/deals",
]);

type ApiState = {
  onboardingRequired: boolean;
  planCalls: number;
  reviewCalls: number;
  completionCalls: number;
  checkoutCalls: number;
  unexpectedRequests: string[];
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
    expect(state.unexpectedRequests).toEqual([]);
  });

  test("completion releases the guard and remains idempotent when repeated", async ({ page }, testInfo) => {
    const state = newApiState();
    await mockApi(page, state);
    await installAuthenticatedSession(page, true);

    await page.goto("/onboarding", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Configuração obrigatória do primeiro acesso")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Próximo" }).click();
    await expect(page.getByRole("heading", { name: "Conte como sua empresa trabalha" })).toBeVisible();
    // F0-E1: os nichos antigos saíram (B2/C1); a v1 tem Serviços, Comércio e Serviços e comércio.
    await page.getByRole("button", { name: /^Comércio Vende/ }).click();
    await page.getByRole("button", { name: "Próximo" }).click();
    await expect(page.getByRole("heading", { name: "Canais e cobrança" })).toBeVisible();
    await page.getByRole("button", { name: "Próximo" }).click();
    await expect(page.getByRole("heading", { name: "Como será o atendimento?" })).toBeVisible();
    await page.getByRole("button", { name: "Próximo" }).click();
    await expect(page.getByRole("heading", { name: "Revise a configuração" })).toBeVisible();
    await page.getByRole("button", { name: "Salvar e conectar WhatsApp" }).click();

    await expect(page).toHaveURL(/\/dashboard\/whatsapp$/);
    await expectNoErrorBoundary(page);
    await attachScreenshot(page, testInfo, "completed-dashboard");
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
          activationStatus: "channel_pending",
          activatedModules: ["CRM", "WhatsApp", "Agenda"],
        },
      },
    });
    expect(state.completionCalls).toBe(2);
    expect(await page.evaluate(() => {
      const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as {
        state?: { onboardingRequired?: boolean; nextRoute?: string | null };
      };
      return {
        onboardingRequired: persisted.state?.onboardingRequired,
        nextRoute: persisted.state?.nextRoute,
      };
    })).toEqual({ onboardingRequired: false, nextRoute: null });
    expect(state.checkoutCalls).toBe(0);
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
        activationStatus: "channel_pending",
        activatedModules: ["CRM", "WhatsApp", "Agenda"],
      });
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
    if (/^\/api\/companies\/[^/]+(?:\/settings)?$/u.test(path) && request.method() === "PATCH") {
      return json(route, 200, {});
    }
    state.unexpectedRequests.push(`${request.method()} ${path}`);
    return json(route, 501, { code: "E2E_UNEXPECTED_REQUEST" });
  });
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
