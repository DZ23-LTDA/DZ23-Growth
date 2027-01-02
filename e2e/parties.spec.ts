import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G1 — clientes e fornecedores no navegador de verdade, com a API simulada (`page.route`, mesmo
 * molde do `onboarding.spec.ts` e da sessão do dono da F1). Nada sai da máquina: a barreira de rede
 * corta qualquer host que não seja 127.0.0.1.
 *
 * Jornada: lista → ficha 360° (Resumo com zero real) → crédito pede confirmação do custo e cai em
 * "Pronto, aguardando credencial" → novo cliente com CPF inválido (erro no campo) → CPF válido →
 * 409 de duplicado → "Abrir cadastro". Em 390 px, sem rolagem horizontal e com cartões.
 */
const apiUrl = urlDaApiDoE2E();

const MARIA = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "pf",
  roles: ["customer"],
  name: "Maria Souza",
  email: "maria@exemplo.com",
  phone: "(11) 3333-4444",
  document: { kind: "cpf", value: "52998224725" },
  taxpayerIndicator: "nao_contribuinte",
  tags: ["vip"],
  addresses: [{ id: "a1", kind: "principal", city: "Campinas", state: "SP", country: "BR" }],
  contacts: [],
  creditLimitCents: null,
  creditStatus: "sem_consulta",
  active: true,
  ownerId: "dono-a",
  isDemo: false,
  createdAt: "2026-11-01T12:00:00.000Z",
  updatedAt: "2026-11-01T12:00:00.000Z",
};

const SUMMARY = {
  partyId: MARIA.id,
  salesCount: 0,
  lastSaleAt: null,
  totalSoldCents: 0,
  openReceivablesCents: 0,
  overdueReceivablesCents: 0,
  quotesOpen: 0,
  creditStatus: "sem_consulta",
  lastCreditCheckAt: null,
  anonymized: false,
  restricted: [],
};

interface PartiesApiState {
  listQueries: Array<Record<string, string>>;
  creditBodies: unknown[];
  createBodies: unknown[];
}

async function mockPartiesApi(page: Page): Promise<PartiesApiState> {
  const state: PartiesApiState = { listQueries: [], creditBodies: [], createBodies: [] };
  const apiOrigin = new URL(apiUrl).origin;
  // Registrada depois da sessão do dono: o Playwright consulta primeiro a rota mais nova.
  await page.context().route("**/*", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== apiOrigin || request.method() === "OPTIONS") return route.fallback();
    const json = (status: number, body: unknown) => route.fulfill({
      status,
      contentType: "application/json",
      headers: { "access-control-allow-origin": request.headers().origin ?? "*", "access-control-allow-credentials": "true" },
      body: JSON.stringify(body),
    });
    const path = url.pathname;
    if (path === "/api/parties" && request.method() === "GET") {
      state.listQueries.push(Object.fromEntries(url.searchParams));
      return json(200, { success: true, data: { items: [MARIA], total: 1, page: 1, pageSize: 20 } });
    }
    if (path === "/api/parties" && request.method() === "POST") {
      state.createBodies.push(request.postDataJSON());
      return json(409, {
        success: false,
        data: null,
        error: {
          code: "PARTY_DOCUMENT_DUPLICATE",
          message: "Já existe um cadastro com este CPF. Abrir cadastro?",
          details: { existingId: MARIA.id, existingName: MARIA.name },
        },
      });
    }
    if (path === `/api/parties/${MARIA.id}`) return json(200, { success: true, data: MARIA });
    if (path === `/api/parties/${MARIA.id}/summary`) return json(200, { success: true, data: SUMMARY });
    if (path === `/api/parties/${MARIA.id}/credit-checks` && request.method() === "GET") {
      return json(200, { success: true, data: { items: [] } });
    }
    if (path === `/api/parties/${MARIA.id}/credit-checks` && request.method() === "POST") {
      state.creditBodies.push(request.postDataJSON());
      return json(503, {
        success: false,
        data: null,
        error: { code: "CREDIT_PROVIDER_NOT_CONFIGURED", message: "A consulta de crédito está pronta e aguarda a credencial do provedor." },
      });
    }
    if (path === "/api/price-lists" || path === "/api/salespeople") return json(200, { success: true, data: { items: [] } });
    return route.fallback();
  });
  return state;
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(async () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
}

async function attach(page: Page, testInfo: TestInfo, name: string) {
  await testInfo.attach(name, { body: await page.screenshot({ fullPage: true, animations: "disabled" }), contentType: "image/png" });
}

test.describe("F2-G1 — clientes e fornecedores", () => {
  test("lista, ficha 360°, crédito sem credencial e duplicado com \"Abrir cadastro\"", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Jornada completa só no Chromium de mesa; 390 px tem teste próprio.");
    const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
    const state = await mockPartiesApi(page);

    await openRoute(page, "/dashboard/contatos");
    await expect(page.getByRole("heading", { level: 1, name: "Clientes" })).toBeVisible();
    const table = page.getByRole("table", { name: "Clientes" });
    await expect(table.getByText("Maria Souza")).toBeVisible();
    await expect(table.getByText("529.982.247-25")).toBeVisible();
    expect(state.listQueries[0]).toMatchObject({ role: "customer", active: "true" });
    await attach(page, testInfo, "g1-lista");

    // Busca com máscara vai ao servidor como digitada.
    await page.getByRole("searchbox", { name: "Buscar", exact: true }).fill("529.982.247-25");
    await expect.poll(() => state.listQueries.some((query) => query.q === "529.982.247-25")).toBe(true);

    // Ficha 360°: zero real ("R$ 0,00 · Nenhuma venda").
    await table.getByText("Maria Souza").click();
    const panel = page.getByRole("dialog", { name: "Maria Souza" });
    const total = panel.getByRole("group", { name: "Total vendido" });
    await expect(total).toContainText("R$ 0,00");
    await expect(total).toContainText("Nenhuma venda");
    await attach(page, testInfo, "g1-ficha-resumo");

    // Crédito: confirmação do custo antes de qualquer chamada; sem provedor, "aguardando credencial".
    await panel.getByRole("tab", { name: "Crédito" }).click();
    await panel.getByRole("button", { name: "Consultar crédito" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Consultar crédito agora?" });
    await expect(confirm).toContainText("consulta paga");
    expect(state.creditBodies).toEqual([]);
    await confirm.getByRole("button", { name: "Confirmar e consultar" }).click();
    await expect(panel.getByText("Pronto, aguardando credencial")).toBeVisible();
    expect(state.creditBodies).toHaveLength(1);
    expect(state.creditBodies[0]).toMatchObject({ confirmCost: true });
    await attach(page, testInfo, "g1-credito-aguardando");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();

    // Novo cliente: CPF inválido fica no campo; válido vai ao servidor e o 409 oferece abrir o existente.
    await page.getByRole("button", { name: "Novo cliente" }).click();
    const form = page.getByRole("dialog", { name: "Novo cliente" });
    await form.getByLabel("Nome", { exact: true }).fill("Maria S.");
    await form.getByLabel("CPF", { exact: true }).fill("529.982.247-26");
    await form.getByRole("button", { name: "Salvar" }).click();
    await expect(form.getByLabel("CPF", { exact: true })).toHaveAttribute("aria-invalid", "true");
    await expect(form.getByText(/CPF inválido/)).toBeVisible();
    expect(state.createBodies).toEqual([]);
    await attach(page, testInfo, "g1-cpf-invalido");

    await form.getByLabel("CPF", { exact: true }).fill("529.982.247-25");
    await form.getByRole("button", { name: "Salvar" }).click();
    const alert = form.getByRole("alert");
    await expect(alert).toContainText("Já existe um cadastro com este documento: Maria Souza.");
    expect(state.createBodies[0]).toMatchObject({ kind: "pf", roles: ["customer"], name: "Maria S.", document: "52998224725" });
    await attach(page, testInfo, "g1-duplicado");
    await alert.getByRole("button", { name: "Abrir cadastro" }).click();
    await expect(page.getByRole("dialog", { name: "Maria Souza" })).toBeVisible();

    expect(external).toEqual([]);
  });

  test("390 px: cartões, sem rolagem horizontal, ficha em tela cheia", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Largura controlada no Chromium.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
    await mockPartiesApi(page);

    await openRoute(page, "/dashboard/contatos");
    const cards = page.getByRole("list", { name: "Clientes" });
    await expect(cards.getByText("Maria Souza")).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await attach(page, testInfo, "g1-390-lista");

    await cards.getByRole("button").first().click();
    const panel = page.getByRole("dialog", { name: "Maria Souza" });
    await expect(panel.getByRole("group", { name: "Total vendido" })).toContainText("R$ 0,00");
    await expectNoHorizontalOverflow(page);
    await attach(page, testInfo, "g1-390-ficha");
    expect(external).toEqual([]);
  });
});
