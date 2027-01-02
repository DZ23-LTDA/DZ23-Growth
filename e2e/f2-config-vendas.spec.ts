import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G4 — Configurações › Vendas no navegador real, com a API da C3 simulada (padrão de
 * `f2-catalogo.spec.ts`: nada sai da máquina). Determinístico: o estado vive na memória do teste e
 * cada pedido é registrado para conferir o contrato (pontos-base, centavos, idempotencyKey, só o que
 * mudou na numeração, numeração que não volta).
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const ROTA = "/dashboard/configuracoes/vendas";
const ARROZ = { id: "11111111-1111-4111-8111-111111111111", type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN", salePriceCents: 2990, fiscal: {}, variants: [], kit: null, active: true, ownerId: "dono-a", isDemo: false, createdAt: "", updatedAt: "" };

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

interface State {
  priceLists: Array<Record<string, unknown>>;
  salespeople: Array<Record<string, unknown>>;
  rules: Array<Record<string, unknown>>;
  settings: { maxDiscountBp: number; defaultValidityDays: number; defaultInstallments: number; defaultIntervalDays: number; quoteFooter: string | null; nextNumbers: Record<string, number> };
  posts: Array<{ path: string; body: Record<string, unknown> }>;
  puts: Array<Record<string, unknown>>;
}

function newState(): State {
  return {
    priceLists: [],
    salespeople: [],
    rules: [],
    settings: { maxDiscountBp: 1000, defaultValidityDays: 15, defaultInstallments: 1, defaultIntervalDays: 30, quoteFooter: null, nextNumbers: { orcamento: 10, pedido: 1, venda: 42, contrato: 3 } },
    posts: [],
    puts: [],
  };
}

async function fulfill(route: Route, status: number, data: unknown) {
  const origin = route.request().headers().origin ?? "*";
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": origin, "access-control-allow-credentials": "true" },
    body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
  });
}

async function mockPricing(page: Page, state: State) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/api/catalog/items") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const items = !q || "arroz 5 kg arz-5".includes(q) ? [ARROZ] : [];
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 200 });
    }
    if (path === "/api/catalog/categories") return fulfill(route, 200, { items: [{ id: "22222222-2222-4222-8222-222222222222", name: "Mercearia" }] });
    if (path === "/api/users") {
      return fulfill(route, 200, { items: [
        { id: "u-carla", name: "Carla Dias", email: "carla@empresa.test", role: "seller", membershipRole: "seller", membershipStatus: "active" },
      ], total: 1 });
    }
    if (path === "/api/price-lists" && method === "GET") return fulfill(route, 200, { items: state.priceLists });
    if (path === "/api/price-lists" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const { idempotencyKey: _key, items = [], ...fields } = body;
      void _key;
      const list = { ...fields, id: `lista-${state.priceLists.length + 1}`, itemCount: (items as unknown[]).length, createdAt: "", updatedAt: "", version: "tabela-v1" };
      state.priceLists.push(list);
      return fulfill(route, 201, { priceList: { ...list, items } });
    }
    if (path === "/api/salespeople" && method === "GET") return fulfill(route, 200, { items: state.salespeople });
    if (path === "/api/salespeople" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const { idempotencyKey: _key, ...fields } = body;
      void _key;
      const person = { ...fields, id: `vendedor-${state.salespeople.length + 1}` };
      state.salespeople.push(person);
      return fulfill(route, 201, { salesperson: person });
    }
    if (path === "/api/commission-rules" && method === "GET") return fulfill(route, 200, { items: state.rules });
    if (path === "/api/commission-rules" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const { idempotencyKey: _key, ...fields } = body;
      void _key;
      const rule = { ...fields, id: `regra-${state.rules.length + 1}` };
      state.rules.push(rule);
      return fulfill(route, 201, { rule });
    }
    if (path === "/api/sales/settings" && method === "GET") return fulfill(route, 200, { settings: state.settings });
    if (path === "/api/sales/settings" && method === "PUT") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.puts.push(body);
      const next = (body.nextNumbers ?? {}) as Record<string, number>;
      for (const [kind, value] of Object.entries(next)) {
        if (value < (state.settings.nextNumbers[kind] ?? 1)) {
          return fulfill(route, 409, { code: "SEQUENCE_CANNOT_GO_BACK", message: "A numeração só pode avançar." });
        }
      }
      const { nextNumbers: _numbers, ...rest } = body;
      void _numbers;
      state.settings = { ...state.settings, ...rest, nextNumbers: { ...state.settings.nextNumbers, ...next } } as State["settings"];
      return fulfill(route, 200, { settings: state.settings });
    }
    return route.fallback();
  });
}

test.describe("F2-G4 Configurações › Vendas (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("tabela de preço, vendedor, regra com prévia e numeração que só avança", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio abaixo.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockPricing(page, state);

    await openRoute(page, ROTA);
    await expect(page.getByRole("heading", { level: 1, name: "Vendas" })).toBeVisible();
    await expect(page.getByText("Nenhuma tabela de preço")).toBeVisible();
    const axeInicial = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(axeInicial.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
    await capture(page, testInfo, "01-tabelas-vazio", true);

    // Tabela percentual −10 %.
    await page.getByRole("button", { name: "Nova tabela" }).click();
    const tabela = page.getByRole("dialog", { name: "Nova tabela de preço" });
    await tabela.getByLabel("Nome").fill("Atacado");
    await tabela.getByLabel("Ajuste sobre o preço do item (%)").fill("-10");
    await capture(page, testInfo, "02-nova-tabela");
    await tabela.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Nova tabela de preço" })).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Tabelas de preço" }).getByText("Percentual: -10 %")).toBeVisible();
    expect(state.posts[0]?.body).toMatchObject({ name: "Atacado", kind: "percentual", adjustmentBp: -1000, appliesTo: "todos", active: true });
    expect(String(state.posts[0]?.body.idempotencyKey)).toMatch(/^tabela-preco_/u);

    // Vendedor vinculado a membro ativo (navegação das abas pelo teclado).
    await page.getByRole("tab", { name: "Tabelas de preço" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: "Vendedores" })).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(/aba=vendedores/u);
    await page.getByRole("button", { name: "Novo vendedor" }).click();
    const vendedor = page.getByRole("dialog", { name: "Novo vendedor" });
    await vendedor.getByLabel("Nome").fill("Carla Dias");
    await expect(vendedor.getByRole("option", { name: "Carla Dias (carla@empresa.test)" })).toBeAttached();
    await vendedor.getByLabel("Usuário do sistema").selectOption("u-carla");
    await vendedor.getByLabel("Comissão padrão (%)").fill("4,5");
    await vendedor.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Novo vendedor" })).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Vendedores" }).getByText("4,5 %")).toBeVisible();
    expect(state.posts[1]?.body).toMatchObject({ name: "Carla Dias", userId: "u-carla", defaultCommissionBp: 450, active: true });

    // Regra por item com prévia.
    await page.getByRole("tab", { name: "Regras de comissão" }).click();
    await page.getByRole("button", { name: "Nova regra" }).click();
    const regra = page.getByRole("dialog", { name: "Nova regra de comissão" });
    await regra.getByLabel("Vendedor").selectOption({ label: "Carla Dias" });
    await regra.getByLabel("Vale para").selectOption("item");
    await regra.getByLabel("Buscar item").fill("arroz");
    await regra.getByRole("button", { name: "Escolher Arroz 5 kg" }).click();
    await regra.getByLabel("Comissão (%)").fill("5");
    await expect(regra.getByText("Numa venda de R$ 1.000,00 deste item, a comissão seria R$ 50,00.")).toBeVisible();
    const axePainel = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(axePainel.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
    await capture(page, testInfo, "03-regra-previa");
    await regra.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Nova regra de comissão" })).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Regras de comissão" }).getByText("Item: Arroz 5 kg")).toBeVisible();
    expect(state.posts[2]?.body).toMatchObject({ salespersonId: "vendedor-1", scope: "item", itemId: ARROZ.id, percentBp: 500, base: "faturamento" });

    // Numeração: voltar é barrado na tela; avançar manda só o que mudou.
    await page.getByRole("tab", { name: "Numeração e padrões" }).click();
    const form = page.getByRole("form", { name: "Numeração e padrões" });
    const venda = form.getByLabel("Próximo número de venda");
    await expect(venda).toHaveValue("42");
    await venda.fill("40");
    await form.getByRole("button", { name: "Salvar" }).click();
    await expect(form.getByText("A numeração só pode avançar. O próximo número já é 42.")).toBeVisible();
    await expect(venda).toBeFocused();
    expect(state.puts).toHaveLength(0);
    await capture(page, testInfo, "04-numeracao-so-avanca");
    await venda.fill("100");
    await form.getByLabel("Desconto máximo sem aprovação (%)").fill("7,5");
    await form.getByRole("button", { name: "Salvar" }).click();
    await expect(page.getByText("Configurações de venda salvas.")).toBeVisible();
    expect(state.puts[0]).toEqual({ maxDiscountBp: 750, nextNumbers: { venda: 100 } });
    await expect(form.getByText("Atual: 100. Só pode aumentar.")).toBeVisible();
    await capture(page, testInfo, "05-numeracao-salva", true);
    expect(external).toEqual([]);
  });

  test("390 px: abas roláveis, lista em cartões, sem rolagem lateral e painel em tela cheia", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    state.priceLists.push({ id: "lista-1", name: "Revenda com nome bem comprido para testar a quebra", kind: "fixa", appliesTo: "produtos", active: true, itemCount: 12, validFrom: "2026-12-01", validTo: "2026-12-31", createdAt: "", updatedAt: "", version: "tabela-v1" });
    await mockPricing(page, state);
    await openRoute(page, ROTA);
    await expect(page.getByRole("list", { name: "Tabelas de preço" }).getByText(/Revenda com nome/u)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "06-vendas-390", true);
    await page.getByRole("button", { name: "Nova tabela" }).click();
    const painel = page.getByRole("dialog", { name: "Nova tabela de preço" });
    await expect(painel).toBeVisible();
    // Mede depois da animação de entrada (durante o deslize a largura sai com fração de pixel).
    await expect.poll(async () => Math.round((await painel.boundingBox())?.x ?? -1)).toBe(0);
    expect(Math.round((await painel.boundingBox())?.width ?? 0)).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "07-painel-390");
    expect(external).toEqual([]);
  });
});
