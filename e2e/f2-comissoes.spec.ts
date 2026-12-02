import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";

import { isAvailable } from "../src/app/modules/types";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute } from "./helpers/owner-session";
import { preparePersonaSession } from "./helpers/seller-session";

/**
 * F2-G6 — Comissões no navegador real, com a API da C6 simulada (padrão de
 * `f2-config-vendas.spec.ts`: nada sai da máquina). O estado vive na memória do teste e cada pedido
 * é registrado para conferir o contrato (centavos, período, idempotencyKey, 422 "nada a pagar",
 * 409 de título com baixa no desfazer, "só os seus" do vendedor).
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const ROTA = "/dashboard/comissoes";
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

const ANA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BRUNO = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CARLA = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

async function axe(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(TAGS);
  const result = await (include ? builder.include(include) : builder).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

interface Seller { id: string; name: string; ownerId: string; expectedCents: number; releasedCents: number; paidCents: number; nothingOnServer?: boolean }

interface State {
  sellers: Seller[];
  posts: Array<{ path: string; body: Record<string, unknown> }>;
  gets: string[];
}

function newState(): State {
  return {
    sellers: [
      { id: ANA, name: "Ana Souza", ownerId: "u-ana", expectedCents: 15_000, releasedCents: 10_000, paidCents: 0 },
      { id: BRUNO, name: "Bruno Lima", ownerId: "vendedor-a", expectedCents: 5_000, releasedCents: 0, paidCents: 0 },
      // Resumo diz que tem, mas o servidor já pagou noutra aba: o POST responde 422.
      { id: CARLA, name: "Carla Dias", ownerId: "u-carla", expectedCents: 2_000, releasedCents: 2_000, paidCents: 0, nothingOnServer: true },
    ],
    posts: [],
    gets: [],
  };
}

function entries(state: State, ownerFilter?: string) {
  const all = [
    { id: "e1", saleId: "s1", saleNumber: 42, saleIssueDate: "2026-12-02", saleItemId: "i1", itemId: "p1", salespersonId: ANA, ruleId: "r1", kind: "comissao", baseMode: "faturamento", baseCents: 100_000, percentBp: 1000, amountCents: 10_000, ownerId: "u-ana", reversedEntryId: null, paidCents: state.sellers[0]!.paidCents, status: state.sellers[0]!.paidCents > 0 ? "paga" : "prevista", createdAt: "", updatedAt: "", releasedCents: 10_000, payableCents: 10_000 - state.sellers[0]!.paidCents },
    { id: "e2", saleId: "s2", saleNumber: 43, saleIssueDate: "2026-12-01", saleItemId: "i2", itemId: "p2", salespersonId: ANA, ruleId: null, kind: "comissao", baseMode: "recebimento", baseCents: 100_000, percentBp: 500, amountCents: 5_000, ownerId: "u-ana", reversedEntryId: null, paidCents: 0, status: "prevista", createdAt: "", updatedAt: "", releasedCents: 0, payableCents: 0 },
    { id: "e3", saleId: "s3", saleNumber: 44, saleIssueDate: "2026-12-01", saleItemId: "i3", itemId: "p3", salespersonId: BRUNO, ruleId: "r2", kind: "comissao", baseMode: "recebimento", baseCents: 100_000, percentBp: 500, amountCents: 5_000, ownerId: "vendedor-a", reversedEntryId: null, paidCents: 0, status: "prevista", createdAt: "", updatedAt: "", releasedCents: 0, payableCents: 0 },
    { id: "e4", saleId: "s4", saleNumber: 45, saleIssueDate: "2026-12-01", saleItemId: "i4", itemId: "p4", salespersonId: CARLA, ruleId: "r2", kind: "comissao", baseMode: "faturamento", baseCents: 40_000, percentBp: 500, amountCents: 2_000, ownerId: "u-carla", reversedEntryId: null, paidCents: 0, status: "prevista", createdAt: "", updatedAt: "", releasedCents: 2_000, payableCents: 2_000 },
  ];
  return ownerFilter ? all.filter((entry) => entry.ownerId === ownerFilter) : all;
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

/** Simula a C6. `ownerFilter` = o servidor filtrando "só os seus" (vendedor). */
async function mockCommissions(page: Page, state: State, ownerFilter?: string) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/api/commission-rules") {
      return fulfill(route, 200, { items: [
        { id: "r1", salespersonId: null, scope: "item", itemId: "p1", percentBp: 1000, base: "faturamento", active: true },
        { id: "r2", salespersonId: null, scope: "geral", percentBp: 500, base: "recebimento", active: true },
      ] });
    }
    if (path === "/api/commissions/summary" && method === "GET") {
      state.gets.push(`${path}${url.search}`);
      const sellers = state.sellers.filter((seller) => !ownerFilter || seller.ownerId === ownerFilter);
      const items = sellers.map((seller) => ({
        salespersonId: seller.id, salespersonName: seller.name, entryCount: 1,
        expectedCents: seller.expectedCents, releasedCents: seller.releasedCents, paidCents: seller.paidCents,
        payableCents: seller.releasedCents - seller.paidCents,
      }));
      const sum = (key: "expectedCents" | "releasedCents" | "paidCents" | "payableCents") => items.reduce((acc, row) => acc + row[key], 0);
      return fulfill(route, 200, { items, totals: { expectedCents: sum("expectedCents"), releasedCents: sum("releasedCents"), paidCents: sum("paidCents"), payableCents: sum("payableCents") } });
    }
    if (path === "/api/commissions" && method === "GET") {
      state.gets.push(`${path}${url.search}`);
      let items = entries(state, ownerFilter);
      const seller = url.searchParams.get("salespersonId");
      const status = url.searchParams.get("status");
      if (seller) items = items.filter((entry) => entry.salespersonId === seller);
      if (status) items = items.filter((entry) => entry.status === status);
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 20 });
    }
    if (path === "/api/commissions/payouts" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const seller = state.sellers.find((candidate) => candidate.id === body.salespersonId);
      const payable = seller ? seller.releasedCents - seller.paidCents : 0;
      if (!seller || seller.nothingOnServer || payable <= 0) {
        return fulfill(route, 422, { code: "COMMISSION_NOTHING_TO_PAY", message: "Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas." });
      }
      seller.paidCents += payable;
      return fulfill(route, 201, { payout: { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", salespersonId: seller.id, periodFrom: body.from, periodTo: body.to, dueDate: body.dueDate, totalCents: payable, payableRecordId: "fin-777", status: "aberto", entryCount: 1, idempotencyKey: body.idempotencyKey } });
    }
    if (path.startsWith("/api/commissions/payouts/") && path.endsWith("/cancel") && method === "POST") {
      state.posts.push({ path, body: (request.postDataJSON() ?? {}) as Record<string, unknown> });
      return fulfill(route, 409, { code: "COMMISSION_PAYOUT_PARTIALLY_PAID", message: "O título deste pagamento já tem valor pago no Financeiro. Estorne a baixa lá primeiro e depois cancele o pagamento." });
    }
    return route.fallback();
  });
}

/**
 * A rota nasce com `availableFrom: "F2"` e só existe quando a J1 vira a fase para F2. Antes disso o
 * spec pula com o motivo; `E2E_ROTAS_F2=1` roda contra um build que já tem a rota (verificação da
 * própria G6, com o registro sobreposto fora do repositório).
 */
const rotaDisponivel = isAvailable("F2") || process.env.E2E_ROTAS_F2 === "1";

test.describe("F2-G6 Comissões (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");
  test.skip(!rotaDisponivel, "Comissões entra nas rotas na J1 (CURRENT_PHASE F2); use E2E_ROTAS_F2=1 com um build que tenha a rota.");

  test("dono: resumo por vendedor, regra na linha, pagar com idempotência, 422 e desfazer com 409", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio abaixo.");
    const external = await preparePersonaSession(context, apiUrl, "dono", "comercio");
    const state = newState();
    await mockCommissions(page, state);

    await openRoute(page, ROTA);
    await expect(page.getByRole("heading", { level: 1, name: "Comissões" })).toBeVisible();
    const ana = page.getByRole("region", { name: "Ana Souza" });
    await expect(ana).toContainText("A pagar: R$ 100,00");
    const tabela = page.getByRole("table", { name: "Comissões por venda" });
    await expect(tabela.getByText("Regra: item, 10 %")).toBeVisible();
    await expect(tabela.getByText("Regra: padrão do vendedor, 5 %")).toBeVisible();
    await expect(tabela.getByText("Regra: geral, 5 %").first()).toBeVisible();
    await expect(page.getByRole("region", { name: "Bruno Lima" }).getByRole("button", { name: "Pagar comissões de Bruno Lima" })).toBeDisabled();
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "01-comissoes-dono", true);

    // Filtro por vendedor vai ao servidor.
    await page.getByLabel("Vendedor", { exact: true }).selectOption({ label: "Bruno Lima" });
    await expect(tabela.getByText("Venda nº 44")).toBeVisible();
    await expect(tabela.getByText("Venda nº 42")).toHaveCount(0);
    expect(state.gets.some((get) => get.includes(`salespersonId=${BRUNO}`))).toBe(true);
    await page.getByLabel("Vendedor", { exact: true }).selectOption({ label: "Todos os vendedores" });

    // CSV das linhas da página.
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Baixar CSV" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^comissoes-\d{4}-\d{2}-01-a-\d{4}-\d{2}-\d{2}\.csv$/u);
    const csv = readFileSync((await download.path())!, "utf-8");
    expect(csv).toContain("Venda;Data da venda;Vendedor;Regra");
    expect(csv).toContain("42;02/12/2026;Ana Souza;Regra: item, 10 %");

    // Pagar Ana: prévia do liberado, confirmação, título no Financeiro.
    await ana.getByRole("button", { name: "Pagar comissões de Ana Souza" }).click();
    const dialogo = page.getByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await expect(dialogo.getByText("R$ 100,00").first()).toBeVisible();
    // Axe depois da animação de entrada (no meio do esmaecimento o contraste sai falso).
    await expect.poll(() => dialogo.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
    expect(await axe(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "02-pagar-previa");
    await dialogo.getByLabel("Vencimento do título").fill("2026-12-20");
    await dialogo.getByRole("button", { name: "Confirmar pagamento" }).click();
    await expect(dialogo.getByText("Título a pagar criado no Financeiro.")).toBeVisible();
    await expect(dialogo.getByRole("link", { name: "Ver o título no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro?registro=fin-777");
    const pagamento = state.posts.find((post) => post.path === "/api/commissions/payouts")!;
    expect(pagamento.body).toMatchObject({ salespersonId: ANA, dueDate: "2026-12-20" });
    expect(String(pagamento.body.idempotencyKey)).toMatch(/^comissao-pagamento_/u);
    expect(String(pagamento.body.from)).toMatch(/^\d{4}-\d{2}-01$/u);
    await capture(page, testInfo, "03-pagamento-criado");

    // Desfazer com baixa parcial no Financeiro: 409 explica e aponta o Financeiro.
    await dialogo.getByRole("button", { name: "Desfazer pagamento" }).click();
    await expect(dialogo.getByRole("alert")).toContainText("Estorne a baixa lá primeiro");
    await capture(page, testInfo, "04-desfazer-409");
    await dialogo.getByRole("button", { name: "Fechar" }).click();

    // Resumo recarregado: Ana sem nada a pagar.
    await expect(page.getByRole("region", { name: "Ana Souza" }).getByRole("button", { name: "Pagar comissões de Ana Souza" })).toBeDisabled();
    await expect(page.getByRole("table", { name: "Comissões por venda" }).getByText("Paga")).toBeVisible();

    // 422 "nada a pagar" (resumo desatualizado) vira mensagem.
    await page.getByRole("region", { name: "Carla Dias" }).getByRole("button", { name: "Pagar comissões de Carla Dias" }).click();
    const carla = page.getByRole("dialog", { name: "Pagar comissões de Carla Dias" });
    await carla.getByRole("button", { name: "Confirmar pagamento" }).click();
    await expect(carla.getByRole("alert")).toContainText("Não há comissão liberada a pagar neste período.");
    await expect(carla.getByRole("button", { name: "Confirmar pagamento" })).toBeDisabled();
    await capture(page, testInfo, "05-nada-a-pagar-422");
    expect(external).toEqual([]);
  });

  test("vendedor: só as suas, sem seletor de vendedor e sem pagar", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await preparePersonaSession(context, apiUrl, "vendedor", "comercio");
    const state = newState();
    await mockCommissions(page, state, "vendedor-a");
    await openRoute(page, ROTA);
    await expect(page.getByText("Você vê só as suas comissões.")).toBeVisible();
    await expect(page.getByRole("table", { name: "Comissões por venda" }).getByText("Venda nº 44")).toBeVisible();
    await expect(page.getByLabel("Vendedor", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Pagar comissões/u })).toHaveCount(0);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "06-comissoes-vendedor", true);
    expect(external).toEqual([]);
  });

  test("390 px: cartões, sem rolagem lateral e diálogo dentro da tela", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await preparePersonaSession(context, apiUrl, "dono", "comercio");
    const state = newState();
    await mockCommissions(page, state);
    await openRoute(page, ROTA);
    await expect(page.getByRole("list", { name: "Comissões por venda" }).getByText("Venda nº 42")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "07-comissoes-390", true);
    await page.getByRole("button", { name: "Pagar comissões de Ana Souza" }).click();
    const dialogo = page.getByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await expect(dialogo).toBeVisible();
    await expect.poll(async () => Math.round(((await dialogo.boundingBox())?.x ?? -1))).toBeGreaterThanOrEqual(0);
    const box = await dialogo.boundingBox();
    expect(Math.round((box?.x ?? 0) + (box?.width ?? 0))).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "08-pagar-390");
    expect(external).toEqual([]);
  });
});
