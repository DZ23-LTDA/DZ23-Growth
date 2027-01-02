import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G10 — Funil (Kanban) no domínio novo, no navegador real, com a API da C7 simulada (padrão de
 * `f2-config-vendas.spec.ts`: nada sai da máquina). O estado vive na memória do teste; cada pedido é
 * registrado para conferir o contrato (etapa e posição no /move, motivo na perda, itens e
 * idempotencyKey no /quote). Mover é provado pelo teclado (espaço, setas, espaço) e pelo mouse.
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const ROTA = "/dashboard/funil";
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

function stage(id: string, name: string, position: number, probabilityBp: number, kind: string) {
  return { id, pipelineId: "p1", name, position, probabilityBp, kind, createdAt: "", updatedAt: "" };
}

const STAGES = [
  stage("s-novo", "Novo lead", 0, 1000, "aberta"),
  stage("s-qual", "Qualificado", 1, 3000, "aberta"),
  stage("s-prop", "Proposta", 2, 6000, "aberta"),
  stage("s-ganho", "Fechado ganho", 3, 10000, "ganha"),
  stage("s-perdido", "Perdido", 4, 0, "perdida"),
];
const PIPELINE = { id: "p1", name: "Funil de vendas", isDefault: true, position: 0, createdAt: "", updatedAt: "", stages: STAGES };
const CESTA_ITEM = { id: "11111111-1111-4111-8111-111111111111", type: "produto", format: "simples", name: "Cesta básica", sku: "CST-1", unit: "UN", salePriceCents: 12990, fiscal: {}, variants: [], kit: null, active: true, ownerId: "dono-a", isDemo: false, createdAt: "", updatedAt: "" };

type Opp = Record<string, unknown> & { id: string; stageId: string; position: number; status: string; title: string };

function opp(id: string, title: string, stageId: string, position: number, extra: Record<string, unknown> = {}): Opp {
  return { id, pipelineId: "p1", stageId, title, valueCents: 0, ownerId: "dono-a", status: "aberta", position, isDemo: false, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...extra };
}

interface State {
  opportunities: Opp[];
  calls: Array<{ path: string; body: Record<string, unknown> }>;
}

function newState(): State {
  return {
    opportunities: [
      opp("o-cesta", "Cestas de Natal", "s-novo", 0, { partyId: "c-mercado", valueCents: 150000, salespersonId: "v-ana", expectedCloseDate: "2026-12-20" }),
      opp("o-uniformes", "Uniformes 2027", "s-novo", 1, { contactName: "Joana (sem cadastro)", valueCents: 82050 }),
      opp("o-brindes", "Brindes de fim de ano", "s-qual", 0, { partyId: "c-mercado", valueCents: 45000, salespersonId: "v-ana" }),
    ],
    calls: [],
  };
}

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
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

/** Reposiciona como a C7: tira da origem, põe no destino no índice e renumera. */
function relocate(state: State, id: string, stageId: string, position: number | undefined, patch: Record<string, unknown>) {
  const moving = state.opportunities.find((item) => item.id === id)!;
  const sameStage = (sid: string) => state.opportunities.filter((item) => item.stageId === sid && item.id !== id).sort((a, b) => a.position - b.position);
  sameStage(moving.stageId).forEach((item, index) => { item.position = index; });
  const target = sameStage(stageId);
  const index = Math.max(0, Math.min(position ?? target.length, target.length));
  target.splice(index, 0, moving);
  Object.assign(moving, patch, { stageId });
  target.forEach((item, at) => { item.position = at; });
  return moving;
}

async function mockFunnel(page: Page, state: State) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const body = method === "GET" ? {} : ((request.postDataJSON() ?? {}) as Record<string, unknown>);
    if (method !== "GET") state.calls.push({ path, body });

    if (path === "/api/crm/pipelines" && method === "GET") return fulfill(route, 200, { items: [PIPELINE] });
    if (path === "/api/crm/opportunities" && method === "GET") {
      const items = state.opportunities.filter((item) => !item.deleted);
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 500 });
    }
    if (path === "/api/crm/opportunities" && method === "POST") {
      const { idempotencyKey: _key, ...fields } = body;
      void _key;
      const stageId = String(fields.stageId ?? "s-novo");
      const created = opp(`o-${state.opportunities.length + 1}`, String(fields.title), stageId, state.opportunities.filter((item) => item.stageId === stageId).length, fields);
      state.opportunities.push(created);
      return fulfill(route, 201, created);
    }
    const action = /^\/api\/crm\/opportunities\/([^/]+)(?:\/(move|win|lose|quote))?$/u.exec(path);
    if (action) {
      const [, id, verb] = action;
      const current = state.opportunities.find((item) => item.id === id);
      if (!current) return fulfill(route, 404, { code: "OPPORTUNITY_NOT_FOUND", message: "Oportunidade não encontrada." });
      if (!verb && method === "GET") return fulfill(route, 200, { opportunity: current, history: [] });
      if (verb === "move") {
        const target = STAGES.find((candidate) => candidate.id === body.stageId)!;
        if (target.kind === "perdida" && !String(body.lostReason ?? "").trim()) {
          return fulfill(route, 422, { code: "OPPORTUNITY_LOST_REASON_REQUIRED", message: "Informe o motivo da perda (ex.: preço, prazo, concorrente)." });
        }
        const status = target.kind === "aberta" ? "aberta" : target.kind;
        return fulfill(route, 200, relocate(state, id!, target.id, body.position as number | undefined, { status, ...(body.lostReason ? { lostReason: body.lostReason } : {}) }));
      }
      if (verb === "win") return fulfill(route, 200, relocate(state, id!, "s-ganho", undefined, { status: "ganha" }));
      if (verb === "lose") {
        if (!String(body.reason ?? "").trim()) return fulfill(route, 422, { code: "OPPORTUNITY_LOST_REASON_REQUIRED", message: "Informe o motivo da perda." });
        return fulfill(route, 200, relocate(state, id!, "s-perdido", undefined, { status: "perdida", lostReason: body.reason }));
      }
      if (verb === "quote") {
        if (!current.partyId) return fulfill(route, 422, { code: "OPPORTUNITY_PARTY_REQUIRED", message: "Vincule um cliente." });
        if (!Array.isArray(body.items) || body.items.length === 0) return fulfill(route, 422, { code: "OPPORTUNITY_QUOTE_ITEMS_REQUIRED", message: "Inclua ao menos um item." });
        const moved = relocate(state, id!, "s-prop", undefined, { quoteId: "q-1" });
        return fulfill(route, 200, { opportunity: moved, quote: { id: "q-1", number: 1, kind: "orcamento" } });
      }
    }
    if (path === "/api/salespeople") return fulfill(route, 200, { items: [{ id: "v-ana", name: "Ana Souza", active: true }] });
    if (path === "/api/parties" && method === "GET") return fulfill(route, 200, { items: [{ id: "c-mercado", name: "Mercado Bom Preço" }], total: 1, page: 1, pageSize: 10 });
    if (path === "/api/parties/c-mercado") return fulfill(route, 200, { id: "c-mercado", name: "Mercado Bom Preço" });
    if (path === "/api/catalog/items") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const items = !q || "cesta básica cst-1".includes(q) ? [CESTA_ITEM] : [];
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 20 });
    }
    return route.fallback();
  });
}

const column = (page: Page, name: string) => page.getByRole("region", { name });

/**
 * Mover pelo teclado como a pessoa faz: espaço pega, setas escolhem, espaço solta. Cada passo espera
 * o anúncio do leitor de tela (a região viva do @dnd-kit), que também prova os textos em português.
 */
async function moverPeloTeclado(page: Page, titulo: string, etapas: string[]) {
  const anuncio = page.locator('[id^="DndLiveRegion"]');
  await page.getByRole("button", { name: `Mover ${titulo}` }).focus();
  await page.keyboard.press("Space");
  // Pegou: o anúncio diz "selecionada" e logo em seguida a etapa de origem.
  await expect(anuncio).toContainText(new RegExp(`${titulo} (selecionada|sobre a etapa)`, "u"));
  // O @dnd-kit só passa a ouvir as setas num `setTimeout(0)` agendado ao pegar o cartão, ANTES de o
  // anúncio aparecer. Uma seta apertada no vão entre o anúncio e esse timer se perde (a pessoa nunca
  // aperta em menos de 1 ms, mas o Playwright sim, sobretudo com a máquina carregada). Esperar um
  // ciclo do navegador garante que o timer do sensor já rodou (timers de mesmo atraso rodam na ordem).
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  for (const etapa of etapas) {
    await page.keyboard.press("ArrowRight");
    await expect(anuncio).toContainText(`${titulo} sobre a etapa ${etapa}.`);
  }
}

async function axe(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(TAGS);
  const result = await (include ? builder.include(include) : builder).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

test.describe("F2-G10 Funil (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("quadro, mover pelo teclado e pelo mouse, perder com motivo, gerar orçamento", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio abaixo.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockFunnel(page, state);

    await openRoute(page, ROTA);
    await expect(page.getByRole("heading", { level: 1, name: "Funil de vendas" })).toBeVisible();
    const novo = column(page, "Novo lead");
    await expect(novo.getByText("2 oportunidades")).toBeVisible();
    await expect(novo.getByText("R$ 2.320,50")).toBeVisible();
    await expect(page.getByRole("article", { name: "Cestas de Natal" }).getByText("Mercado Bom Preço")).toBeVisible();
    await expect(page.getByRole("article", { name: "Cestas de Natal" }).getByText("Ana Souza")).toBeVisible();
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "01-funil-quadro", true);

    // Teclado: espaço pega, duas setas para a direita, espaço solta em "Proposta".
    await moverPeloTeclado(page, "Cestas de Natal", ["Qualificado", "Proposta"]);
    await capture(page, testInfo, "02-teclado-sobre-proposta");
    await page.keyboard.press("Space");
    await expect(column(page, "Proposta").getByRole("article", { name: "Cestas de Natal" })).toBeVisible();
    // A tela mostra o cartão antes de o pedido sair: as leituras de state.calls esperam o valor.
    await expect.poll(() => state.calls.at(-1)).toEqual({ path: "/api/crm/opportunities/o-cesta/move", body: { stageId: "s-prop", position: 0 } });

    // Mouse: arrasta "Uniformes 2027" para "Qualificado".
    const alca = page.getByRole("button", { name: "Mover Uniformes 2027" });
    const destino = column(page, "Qualificado");
    const de = (await alca.boundingBox())!;
    const para = (await destino.boundingBox())!;
    await page.mouse.move(de.x + de.width / 2, de.y + de.height / 2);
    await page.mouse.down();
    await page.mouse.move(de.x + 40, de.y + 10, { steps: 5 });
    await page.mouse.move(para.x + para.width / 2, para.y + para.height - 40, { steps: 15 });
    await page.mouse.up();
    await expect(destino.getByRole("article", { name: "Uniformes 2027" })).toBeVisible();
    await expect.poll(() => state.calls.at(-1)).toEqual({ path: "/api/crm/opportunities/o-uniformes/move", body: { stageId: "s-qual", position: 1 } });
    await capture(page, testInfo, "03-mouse-qualificado", true);

    // Perdido pelo teclado: pede motivo; vazio não envia.
    await moverPeloTeclado(page, "Brindes de fim de ano", ["Proposta", "Fechado ganho", "Perdido"]);
    await page.keyboard.press("Space");
    const perda = page.getByRole("dialog", { name: "Marcar “Brindes de fim de ano” como perdida" });
    await expect(perda).toBeVisible();
    const antes = state.calls.length;
    await perda.getByRole("button", { name: "Marcar como perdida" }).click();
    await expect(perda.getByText("Informe o motivo da perda (ex.: preço, prazo, concorrente).")).toBeVisible();
    await expect(perda.getByLabel("Motivo da perda")).toBeFocused();
    expect(state.calls.length).toBe(antes);
    expect(await axe(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "04-perda-sem-motivo");
    await perda.getByRole("button", { name: "Preço" }).click();
    await perda.getByRole("button", { name: "Marcar como perdida" }).click();
    await expect(perda).toHaveCount(0);
    await expect(column(page, "Perdido").getByRole("article", { name: "Brindes de fim de ano" })).toBeVisible();
    await expect.poll(() => state.calls.at(-1)).toEqual({ path: "/api/crm/opportunities/o-brindes/move", body: { stageId: "s-perdido", position: 0, lostReason: "Preço" } });

    // Gerar orçamento: painel → itens → /quote → abre o orçamento na tela de vendas.
    await page.getByRole("button", { name: "Abrir Cestas de Natal" }).click();
    const painel = page.getByRole("dialog", { name: "Cestas de Natal" });
    await expect(painel).toBeVisible();
    expect(await axe(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "05-painel-oportunidade");
    await painel.getByRole("button", { name: "Gerar orçamento" }).click();
    const orcamento = page.getByRole("dialog", { name: "Gerar orçamento de “Cestas de Natal”" });
    await orcamento.getByLabel("Buscar item").fill("cesta");
    await orcamento.getByRole("button", { name: "Adicionar Cesta básica" }).click();
    await orcamento.getByLabel("Quantidade de Cesta básica").fill("10");
    expect(await axe(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "06-gerar-orcamento");
    await orcamento.getByRole("button", { name: "Gerar orçamento" }).click();
    await expect(page).toHaveURL(/\/dashboard\/vendas\?documento=q-1$/u);
    const quoteCall = state.calls.at(-1)!;
    expect(quoteCall.path).toBe("/api/crm/opportunities/o-cesta/quote");
    expect(quoteCall.body.items).toEqual([{ itemId: CESTA_ITEM.id, quantity: "10" }]);
    expect(String(quoteCall.body.idempotencyKey)).toMatch(/^orcamento-funil_/u);
    expect(external).toEqual([]);
  });

  test("nova oportunidade com cliente e vendedor", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockFunnel(page, state);
    await openRoute(page, ROTA);
    await page.getByRole("button", { name: "Nova oportunidade" }).first().click();
    const painel = page.getByRole("dialog", { name: "Nova oportunidade" });
    await painel.getByLabel("Título").fill("Kit escritório");
    await painel.getByLabel("Buscar cliente").fill("merc");
    await painel.getByRole("button", { name: "Escolher Mercado Bom Preço" }).click();
    await painel.getByLabel("Valor estimado (R$)").fill("2.000,00");
    await painel.getByLabel("Vendedor").selectOption("v-ana");
    expect(await axe(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "07-nova-oportunidade");
    await painel.getByRole("button", { name: "Salvar" }).click();
    await expect(painel).toHaveCount(0);
    await expect(column(page, "Novo lead").getByRole("article", { name: "Kit escritório" })).toBeVisible();
    const call = state.calls.at(-1)!;
    expect(call.path).toBe("/api/crm/opportunities");
    expect(call.body).toMatchObject({ title: "Kit escritório", partyId: "c-mercado", valueCents: 200000, salespersonId: "v-ana", pipelineId: "p1", stageId: "s-novo" });
    expect(String(call.body.idempotencyKey)).toMatch(/^oportunidade_/u);
    expect(external).toEqual([]);
  });

  test("390 px: lista por etapa com seletor, sem rolagem lateral, mover pelo painel", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockFunnel(page, state);
    await openRoute(page, ROTA);
    await expect(page.getByLabel("Etapa")).toBeVisible();
    await expect(page.getByRole("article", { name: "Cestas de Natal" })).toBeVisible();
    await expect(page.getByRole("article", { name: "Brindes de fim de ano" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "08-funil-390", true);
    await page.getByLabel("Etapa").selectOption("s-qual");
    await expect(page.getByRole("article", { name: "Brindes de fim de ano" })).toBeVisible();
    await page.getByRole("button", { name: "Abrir Brindes de fim de ano" }).click();
    const painel = page.getByRole("dialog", { name: "Brindes de fim de ano" });
    await expect.poll(async () => Math.round((await painel.boundingBox())?.x ?? -1)).toBe(0);
    await painel.getByLabel("Mover para a etapa").selectOption("s-prop");
    await painel.getByRole("button", { name: "Mover", exact: true }).click();
    await expect.poll(() => state.calls.at(-1)?.path).toBe("/api/crm/opportunities/o-brindes/move");
    expect(state.calls.at(-1)?.body).toEqual({ stageId: "s-prop" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "09-painel-390");
    expect(external).toEqual([]);
  });
});
