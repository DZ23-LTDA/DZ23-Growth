import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G2 — catálogo no navegador real, com a API simulada (padrão de `onboarding.spec.ts` e
 * `helpers/owner-session.ts`: nada sai da máquina). Determinístico: o estado do catálogo vive na
 * memória deste teste e cada pedido à API do catálogo é registrado para conferir o contrato
 * (centavos, NCM só com dígitos, idempotencyKey, prévia antes da aplicação do reajuste).
 */

const apiUrl = urlDaApiDoE2E();
/** Pasta opcional para guardar as capturas como evidência (fora do relatório do Playwright). */
const shotsDir = process.env.E2E_EVIDENCIA_DIR;

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

type Item = Record<string, unknown> & { id: string; name: string; salePriceCents: number; type: string };

interface CatalogState {
  items: Item[];
  posts: Array<Record<string, unknown>>;
  previews: Array<Record<string, unknown>>;
  applies: Array<Record<string, unknown>>;
  fiscalSearches: string[];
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

async function mockCatalog(page: Page, state: CatalogState) {
  await page.route(`${apiUrl}/api/{catalog,lookups}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/catalog/categories") return fulfill(route, 200, { items: [{ id: "c1", name: "Mercearia" }] });
    if (path === "/api/lookups/fiscal-codes") {
      state.fiscalSearches.push(url.searchParams.get("q") ?? "");
      return fulfill(route, 200, { items: [{ code: "10063021", description: "Arroz semibranqueado ou branqueado, parboilizado" }] });
    }
    if (path === "/api/catalog/items" && request.method() === "GET") {
      const type = url.searchParams.get("type");
      const items = state.items.filter((item) => !type || item.type === type);
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 50 });
    }
    if (path === "/api/catalog/items" && request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.posts.push(body);
      const { idempotencyKey: _key, ...fields } = body;
      void _key;
      const item = {
        ...fields,
        id: `item-${state.items.length + 1}`,
        variants: ((fields.variants as Array<Record<string, unknown>> | undefined) ?? []).map((variant, index) => ({ ...variant, id: `v-${index}` })),
        kit: fields.kit ?? null,
        ownerId: "dono-a",
        isDemo: false,
        createdAt: "2026-12-02T12:00:00.000Z",
        updatedAt: "2026-12-02T12:00:00.000Z",
        version: "item-v1",
      } as Item;
      state.items.push(item);
      const fiscal = fields.fiscal as { ncm?: string } | undefined;
      const warnings = fiscal?.ncm ? [] : [{ code: "NCM_MISSING", severity: "warning", field: "fiscal.ncm", message: "Sem NCM: a nota fiscal vai pedir." }];
      return fulfill(route, 201, { item, warnings });
    }
    if (path === "/api/catalog/price-adjustments/preview") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.previews.push(body);
      const rows = state.items
        .filter((item) => item.type === "produto")
        .map((item) => ({ id: item.id, name: item.name, beforeCents: item.salePriceCents, afterCents: Math.floor((item.salePriceCents * 1.1) / 100) * 100 + 90 }));
      return fulfill(route, 200, { previewToken: "token-e2e", rows, count: rows.length, expiresAt: "2026-12-02T12:10:00.000Z" });
    }
    if (path === "/api/catalog/price-adjustments") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.applies.push(body);
      const preview = state.previews.length > 0;
      if (!preview || body.previewToken !== "token-e2e") return fulfill(route, 409, { code: "PRICE_ADJUSTMENT_STALE", message: "Os preços mudaram. Gere a prévia de novo." });
      for (const item of state.items) {
        if (item.type === "produto") item.salePriceCents = Math.floor((item.salePriceCents * 1.1) / 100) * 100 + 90;
      }
      return fulfill(route, 200, { updated: state.items.filter((item) => item.type === "produto").length });
    }
    return fulfill(route, 501, { code: "E2E_UNEXPECTED_REQUEST", message: `${request.method()} ${path}` });
  });
}

function newState(): CatalogState {
  return { items: [], posts: [], previews: [], applies: [], fiscalSearches: [] };
}

test.describe("F2-G2 catálogo (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("cadastra produto com NCM buscado, produto com 6 variações e reajusta com prévia", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio abaixo.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockCatalog(page, state);

    await openRoute(page, "/dashboard/produtos");
    await expect(page.getByRole("heading", { level: 1, name: "Catálogo" })).toBeVisible();
    await expect(page.getByText("Nenhum produto cadastrado")).toBeVisible();
    await capture(page, testInfo, "01-catalogo-vazio", true);

    // Produto simples com NCM escolhido pela descrição.
    await page.getByRole("button", { name: "Novo produto" }).click();
    const painel = page.getByRole("dialog", { name: "Novo produto" });
    await painel.getByLabel(/^Nome/u).fill("Arroz 5 kg");
    await painel.getByLabel(/^Código \(SKU\)/u).fill("ARZ-5");
    await painel.getByLabel(/^Preço de venda/u).fill("29,90");
    await expect(painel.getByText("Sem NCM: a nota fiscal vai pedir.")).toBeVisible();
    await painel.getByLabel("NCM", { exact: true }).fill("arroz");
    await painel.getByRole("button", { name: /1006\.30\.21/u }).click();
    await expect(painel.getByLabel("NCM", { exact: true })).toHaveValue("1006.30.21");
    await expect(painel.getByText("Sem NCM: a nota fiscal vai pedir.")).toHaveCount(0);
    await capture(page, testInfo, "02-produto-ncm");
    await painel.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Novo produto" })).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Produtos" }).getByText("Arroz 5 kg")).toBeVisible();
    expect(state.posts[0]).toMatchObject({ name: "Arroz 5 kg", sku: "ARZ-5", salePriceCents: 2990, fiscal: { ncm: "10063021" } });
    expect(String(state.posts[0]?.idempotencyKey)).toMatch(/^catalogo_/u);
    expect(state.fiscalSearches).toContain("arroz");

    // Produto com variação: P, M, G × Azul, Preto = 6.
    await page.getByRole("button", { name: "Novo produto" }).click();
    const grade = page.getByRole("dialog", { name: "Novo produto" });
    await grade.getByLabel(/^Nome/u).fill("Camiseta");
    await grade.getByLabel(/^Código \(SKU\)/u).fill("CAM");
    await grade.getByLabel(/^Preço de venda/u).fill("49,90");
    await grade.getByText("Com variação", { exact: true }).click();
    await grade.getByRole("button", { name: "Adicionar atributo" }).click();
    await grade.getByLabel("Nome do atributo 1").fill("Tamanho");
    await grade.getByLabel("Valores de Tamanho").fill("P, M, G");
    await grade.getByLabel("Valores de Tamanho").press("Enter");
    await grade.getByRole("button", { name: "Adicionar atributo" }).click();
    await grade.getByLabel("Nome do atributo 2").fill("Cor");
    await grade.getByLabel("Valores de Cor").fill("Azul, Preto");
    await grade.getByLabel("Valores de Cor").press("Tab");
    await expect(grade.getByRole("list", { name: "Variações" }).getByRole("listitem")).toHaveCount(6);
    await capture(page, testInfo, "03-grade-6-variacoes");
    await grade.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Novo produto" })).toHaveCount(0);
    expect(state.posts[1]).toMatchObject({ format: "com_variacao" });
    expect((state.posts[1]?.variants as unknown[]).length).toBe(6);
    await expect(page.getByText("6 variações")).toBeVisible();

    // Reajuste: Aplicar só depois da prévia.
    await page.getByRole("button", { name: "Reajustar preços" }).click();
    const reajuste = page.getByRole("dialog", { name: "Reajustar preços" });
    await expect(reajuste.getByRole("button", { name: /Aplicar reajuste/u })).toBeDisabled();
    await reajuste.getByLabel("Percentual").fill("10");
    await reajuste.getByLabel("Arredondamento").selectOption("final_90");
    await reajuste.getByRole("button", { name: "Ver prévia" }).click();
    await expect(reajuste.getByRole("table", { name: "Prévia do reajuste" })).toBeVisible();
    await capture(page, testInfo, "04-previa-reajuste");
    expect(state.applies).toHaveLength(0);
    await reajuste.getByRole("button", { name: /Aplicar reajuste em 2 itens/u }).click();
    await expect(page.getByRole("dialog", { name: "Reajustar preços" })).toHaveCount(0);
    expect(state.previews[0]).toEqual({ filter: {}, mode: "percentual", value: 1000, rounding: "final_90" });
    expect(state.applies[0]).toMatchObject({ previewToken: "token-e2e" });
    expect(String(state.applies[0]?.idempotencyKey)).toMatch(/^reajuste_/u);
    await expect(page.getByRole("table", { name: "Produtos" }).getByText("R$ 32,90")).toBeVisible();
    await capture(page, testInfo, "05-depois-reajuste", true);
    expect(external).toEqual([]);
  });

  test("390 px: lista em cartões, sem rolagem lateral, e formulário em tela cheia", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    state.items.push({
      id: "item-1", type: "produto", format: "simples", name: "Café torrado e moído tradicional 500 g embalagem a vácuo", sku: "CAFE-TRAD-500G",
      unit: "UN", salePriceCents: 2190, fiscal: { ncm: "09012100" }, variants: [], kit: null, active: true, ownerId: "dono-a",
      isDemo: false, createdAt: "", updatedAt: "", version: "item-v1",
    });
    await mockCatalog(page, state);
    await openRoute(page, "/dashboard/produtos");
    await expect(page.getByRole("list", { name: "Produtos" }).getByText(/Café torrado/u)).toBeVisible();
    const largura = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(largura).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "06-catalogo-390", true);
    await page.getByRole("button", { name: "Novo produto" }).click();
    const painel = page.getByRole("dialog", { name: "Novo produto" });
    await expect(painel).toBeVisible();
    // F2-J1: mede depois da animação de entrada (durante o deslize a largura sai com fração de pixel,
    // 390,00003), como em f2-config-vendas.spec.ts.
    await expect.poll(async () => Math.round((await painel.boundingBox())?.x ?? -1)).toBe(0);
    expect(Math.round((await painel.boundingBox())?.width ?? 0)).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "07-formulario-390");
    expect(external).toEqual([]);
  });
});
