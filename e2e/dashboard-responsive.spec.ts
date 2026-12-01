import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { exigeAlvoExplicito, urlDaApiDoE2E } from "./helpers/alvo-explicito";

// F1-FIX10: fala com a API de produção; sem alvo explícito o e2e local pula este arquivo.
exigeAlvoExplicito();

const apiBaseUrl = urlDaApiDoE2E();
const email = process.env.E2E_TEST_EMAIL ?? "teste@teste.com.br";
const password = resolvePassword("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE");

const viewports = [
  { width: 1440, height: 900 },
  { width: 1280, height: 720 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  { width: 360, height: 800 },
] as const;

test("dashboard command center remains usable at required viewports", async ({ page }) => {
  test.skip(!password, "Set the test-user password through the secure wrapper.");
  test.setTimeout(180_000);

  // Layout assertions need a deterministic payload; authentication stays real.
  await page.route("**/api/dashboard/summary*", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(dashboardResponse),
  }));

  await page.goto("/auth/login", { waitUntil: "domcontentloaded" });
  await page.getByLabel("E-mail").fill(email);
  await page.locator("input#password").fill(password);
  const loginResponse = page.waitForResponse(
    (response) => response.url() === `${apiBaseUrl}/api/auth/login` && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: /^entrar$/i }).click();
  const loginResult = await loginResponse;
  expect(loginResult.ok(), `login must succeed, got HTTP ${loginResult.status()}`).toBe(true);
  await page.waitForURL(/\/dashboard/, { timeout: 30_000 });

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    // The greeting depends on the time of day, so accept any of the three.
    await expect(page.getByRole("heading", { name: /bom dia|boa tarde|boa noite/i })).toBeVisible();
    await expect(page.getByRole("heading", { name: "O que exige atenção", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Jornada comercial", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Atendimento", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Operação do dia", exact: true })).toBeVisible();
    await expect(page.getByText("Confirmar cobrança do cliente")).toBeVisible();

    const dimensions = await page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      overflowing: [...document.querySelectorAll<HTMLElement>("body *")]
        .filter((element) => element.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
        .slice(0, 5)
        .map((element) => ({ tag: element.tagName, className: element.className, right: Math.round(element.getBoundingClientRect().right) })),
    }));
    expect(dimensions.scrollWidth, `${viewport.width}x${viewport.height} must not scroll horizontally: ${JSON.stringify(dimensions.overflowing)}`)
      .toBeLessThanOrEqual(dimensions.clientWidth);
  }
});

function resolvePassword(passwordEnvName: string, passwordFileEnvName: string): string {
  const direct = process.env[passwordEnvName];
  if (direct) return direct;
  const file = process.env[passwordFileEnvName];
  return file ? readFileSync(file, "utf8").trim() : "";
}

const dashboardResponse = {
  success: true,
  data: {
    contractVersion: "2026-08-15",
    availability: "available",
    period: { from: "2026-07-16T12:00:00.000Z", to: "2026-08-15T12:00:00.000Z", timezone: "America/Sao_Paulo" },
    definitions: {},
    datasets: ["contacts", "deals", "finance", "tasks", "automations", "whatsapp", "modules"].map((resource) => ({ resource, status: "available", recordCount: 1 })),
    metrics: [
      { key: "revenue_received", value: 12500, previousValue: 10000, changePercent: 25, trend: "up", unit: "BRL", status: "available", source: "finance", sourceUpdatedAt: "2026-08-15T11:00:00.000Z" },
      { key: "open_deals", value: 8, previousValue: null, changePercent: null, trend: "flat", unit: "count", status: "available", source: "deals", sourceUpdatedAt: "2026-08-15T11:00:00.000Z" },
    ],
    revenue: [{ period: "2026-08", revenue: 12500, expenses: 4200 }],
    attention: { items: [{
      id: "overdue_task:task-1", kind: "overdue_task", severity: "high", title: "Confirmar cobrança do cliente",
      description: "Tarefa atrasada há 3 dias.", dueAt: "2026-08-12T12:00:00.000Z", responsible: "Ana",
      impact: "Prazo operacional vencido", impactAmount: null, actionLabel: "Abrir tarefa", actionHref: "/dashboard/tarefas",
      source: "tasks", sourceId: "task-1",
    }], total: 1 },
    commercialJourney: [
      { key: "contacts", count: 18, value: null, conversionFromPrevious: null, status: "available", source: "contacts", href: "/dashboard/contatos" },
      { key: "conversations", count: 14, value: null, conversionFromPrevious: null, status: "available", source: "whatsapp", href: "/dashboard/mensagens" },
      { key: "opportunities", count: 8, value: 22000, conversionFromPrevious: null, status: "available", source: "deals", href: "/dashboard/vendas" },
      { key: "proposals", count: 4, value: 12000, conversionFromPrevious: null, status: "available", source: "deals", href: "/dashboard/vendas" },
      { key: "sales", count: 3, value: 9000, conversionFromPrevious: null, status: "available", source: "deals", href: "/dashboard/vendas" },
      { key: "receipts", count: 3, value: 7500, conversionFromPrevious: null, status: "available", source: "finance", href: "/dashboard/financeiro" },
    ],
    financeOverview: {
      status: "available", received: 12500, receivableForecast: 4500, receivableOverdue: 1200,
      payablesOpen: 3100, expensesPaid: 4200, netCashFlow: 8300, projectedNetFlow: 9700,
    },
    serviceOverview: {
      status: "available", awaitingTeamResponse: 4, inProgress: 6, unassigned: 1, aboveSla: 2,
      firstResponseAverageMinutes: 7, volumeByChannel: [{ channel: "whatsapp", count: 12 }],
      priorities: [{ id: "thread-1", customer: "Cliente Exemplo", channel: "whatsapp", priority: "high", assignee: null, slaDueAt: "2026-08-15T11:00:00.000Z", reason: "sla_breached" }],
    },
    operationOverview: {
      tasks: { status: "available", dueToday: 3, overdue: 1, open: 9 },
      enabledOptionalModules: ["agenda", "field-service"],
    },
    recentActivity: { items: [], total: 0, page: 1, pageSize: 10, hasNextPage: false },
    generatedAt: "2026-08-15T12:00:00.000Z",
  },
  error: null,
  meta: {},
  requestId: "dashboard-responsive",
  timestamp: "2026-08-15T12:00:00.000Z",
};
