import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-H4 — LGPD do titular no navegador de verdade, com a API da H3 simulada (`page.route`, mesmo
 * molde de `parties.spec.ts` e `f2-config-vendas.spec.ts`: nada sai da máquina).
 *
 * Jornada: ficha da Maria → aba Privacidade → registrar pedido de anonimização (protocolo e prazo de
 * 15 dias, com chave de idempotência) → "Anonimizar" → confirmação forte (só libera com o protocolo
 * exato) → 409 de título em aberto em português simples → título quitado → anonimização concluída e
 * ficha com o aviso da guarda legal. Em 390 px, sem rolagem lateral. A fila (Configurações › Pedidos
 * de titulares) roda sempre; se a rota sumir do `router.tsx`, o teste falha.
 *
 * SEG-13 — itens em dúvida: com `pendingDoubts` o pedido não é concluído nem recusado à mão; quem trata os
 * pedidos decide cada item ("É desta pessoa, apagar", com confirmação, ou "Não é, manter") e concluir
 * enquanto falta decisão responde 409 `PRIVACY_DOUBTS_PENDING`. No telefone que não dá para ler, seguir sem o
 * número pede um segundo passo, que diz o que fica de fora ("Seguir sem procurar").
 */
const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const FILA = "/dashboard/configuracoes/privacidade-titulares";
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

const MARIA = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "pf",
  roles: ["customer"],
  name: "Maria Souza",
  email: "maria@exemplo.com",
  phone: "(11) 3333-4444",
  document: { kind: "cpf", value: "52998224725" },
  taxpayerIndicator: "nao_contribuinte",
  tags: [],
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

interface State {
  requests: Array<Record<string, unknown>>;
  posts: Array<{ path: string; body: Record<string, unknown> }>;
  openReceivables: boolean;
  anonymized: boolean;
  doubts: Array<Record<string, unknown>>;
  /** Itens que só aparecem na hora de concluir ou recusar: a tela aberta ainda não sabe deles. */
  doubtsOnComplete: Array<Record<string, unknown>>;
}

function newState(): State {
  return { requests: [], posts: [], openReceivables: true, anonymized: false, doubts: [], doubtsOnComplete: [] };
}

const TALK = {
  id: "d-conversa", kind: "conversa", reason: "outro_cadastro", phone: "5511988776655", name: "Marina",
  channel: "meta_whatsapp", lastMessageAt: "2026-12-01T15:00:00.000Z", count: 12, waiting: false,
};
const NEAR = { ...TALK, id: "d-parecido", reason: "numero_parecido", phone: "551133334445", name: "Rosa", count: 1 };
const UNREADABLE = { ...TALK, id: "d-telefone", kind: "telefone", reason: "telefone_ilegivel", phone: "98765", name: null, channel: null, lastMessageAt: null, count: 0 };

function request(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    protocol: "LGPD-2026-000123",
    partyId: MARIA.id,
    requesterName: "Maria Souza",
    channel: "email",
    type: "acesso",
    status: "aberto",
    details: null,
    openedAt: "2026-12-02T12:00:00.000Z",
    dueAt: "2026-12-17T12:00:00.000Z",
    response: null,
    legalBasis: null,
    completedAt: null,
    completedBy: null,
    createdBy: "dono-a",
    createdAt: "2026-12-02T12:00:00.000Z",
    updatedAt: "2026-12-02T12:00:00.000Z",
    daysToDue: 15,
    dueSoon: false,
    ...overrides,
  };
}

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage, animations: "disabled" });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

async function expectNoAxe(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(AXE_TAGS);
  const result = await (include ? builder.include(include) : builder).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(async () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
}

async function mockLgpdApi(page: Page, state: State) {
  const apiOrigin = new URL(apiUrl).origin;
  // Registrada depois da sessão do dono: o Playwright consulta primeiro a rota mais nova.
  await page.context().route("**/*", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== apiOrigin || req.method() === "OPTIONS") return route.fallback();
    const json = (status: number, data: unknown) => route.fulfill({
      status,
      contentType: "application/json",
      headers: { "access-control-allow-origin": req.headers().origin ?? "*", "access-control-allow-credentials": "true" },
      body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
    });
    const path = url.pathname;
    const method = req.method();
    const party = state.anonymized
      ? { ...MARIA, name: "Titular anonimizado LGPD-2026-000123", document: undefined, email: undefined, phone: undefined, addresses: [], anonymizedAt: "2026-12-02T15:00:00.000Z", retentionUntil: "2031-12-31" }
      : MARIA;
    if (path === "/api/parties" && method === "GET") return json(200, { items: [party], total: 1, page: 1, pageSize: 20 });
    if (path === `/api/parties/${MARIA.id}`) return json(200, party);
    if (path === `/api/parties/${MARIA.id}/summary`) {
      return json(200, {
        partyId: MARIA.id, salesCount: 1, lastSaleAt: "2026-11-10", totalSoldCents: 15990,
        openReceivablesCents: state.openReceivables ? 15990 : 0, overdueReceivablesCents: 0, quotesOpen: 0,
        creditStatus: state.anonymized ? null : "sem_consulta", lastCreditCheckAt: null, anonymized: state.anonymized, restricted: [],
      });
    }
    if (path === `/api/parties/${MARIA.id}/credit-checks`) return json(200, { items: [] });
    if (path === "/api/privacy/subject-requests" && method === "GET") {
      const status = url.searchParams.get("status");
      const partyId = url.searchParams.get("partyId");
      const due = url.searchParams.get("dueWithinDays");
      const unfinished = url.searchParams.get("erasePending");
      const id = url.searchParams.get("id");
      const items = state.requests.filter((item) => (!id || item.id === id) && (!status || item.status === status) && (!partyId || item.partyId === partyId) && (!due || item.dueSoon === true)
        && (!unfinished || String(Boolean(item.erasePending || item.pendingDoubts)) === unfinished));
      return json(200, { items, total: items.length, page: 1, pageSize: 50 });
    }
    if (path === "/api/privacy/subject-requests" && method === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const { idempotencyKey: _key, ...fields } = body;
      void _key;
      const created = request({ ...fields, partyId: fields.partyId ?? null });
      state.requests.unshift(created);
      return json(201, created);
    }
    if (path === `/api/parties/${MARIA.id}/anonymize` && method === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      if (state.openReceivables) {
        return json(409, { code: "PARTY_HAS_OPEN_RECEIVABLES", message: "Há valores em aberto. Quite ou cancele antes de anonimizar.", details: { openReceivables: 1 } });
      }
      state.anonymized = true;
      state.requests = state.requests.map((item) => (item.id === body.requestId ? { ...item, status: "concluido", response: "Anonimizado." } : item));
      return json(200, {
        party: { id: MARIA.id, name: "Titular anonimizado LGPD-2026-000123", anonymizedAt: "2026-12-02T15:00:00.000Z", retentionUntil: "2031-12-31" },
        request: state.requests[0],
        erased: ["endereços", "contatos", "e-mail", "telefones"],
        retained: ["nome e documento ligados a 1 venda(s)/pedido(s) e 1 conta(s) a receber, até 2031-12-31 (guarda fiscal e contábil de 5 anos)"],
        retention: { count: 2 },
        cleared: { addresses: 1, contacts: 0, creditChecks: 0, importRows: 0, opportunities: 0, refreshedSearch: 1 },
      });
    }
    const doubt = /^\/api\/privacy\/subject-requests\/([^/]+)\/doubts(?:\/([^/]+))?$/u.exec(path);
    if (doubt && method === "GET") return json(200, { items: state.doubts });
    if (doubt && method === "POST") {
      state.posts.push({ path, body: req.postDataJSON() as Record<string, unknown> });
      state.doubts = state.doubts.filter((item) => item.id !== doubt[2]);
      const left = state.doubts.length;
      state.requests = state.requests.map((item) => (item.id === doubt[1] ? { ...item, pendingDoubts: left || undefined, status: left ? "em_andamento" : "concluido" } : item));
      return json(200, { request: state.requests.find((item) => item.id === doubt[1]), items: state.doubts });
    }
    if (path.startsWith("/api/privacy/subject-requests/") && method === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const id = path.split("/")[4];
      if (/\/(complete|refuse)$/u.test(path) && state.doubtsOnComplete.length > 0) {
        state.doubts = state.doubtsOnComplete;
        const left = state.doubts.length;
        state.requests = state.requests.map((item) => (item.id === id ? { ...item, status: "em_andamento", pendingDoubts: left } : item));
        return json(409, { code: "PRIVACY_DOUBTS_PENDING", message: `Falta decidir ${left} item(ns) em dúvida deste pedido. Abra o pedido e diga, em cada um, se é desta pessoa.`, details: { pendingDoubts: left } });
      }
      const closed = path.endsWith("/refuse") ? "recusado" : "concluido";
      state.requests = state.requests.map((item) => (item.id === id ? { ...item, status: closed, dueSoon: false } : item));
      return json(200, state.requests.find((item) => item.id === id));
    }
    if (path === "/api/sales/documents") return json(200, { items: [], total: 0 });
    if (path === "/api/finance") return json(200, { items: [] });
    if (path === "/api/price-lists" || path === "/api/salespeople") return json(200, { items: [] });
    return route.fallback();
  });
}

async function openQueueRequest(page: Page, protocol: string) {
  const queue = page.getByRole("table", { name: "Pedidos de titulares" }).or(page.getByRole("list", { name: "Pedidos de titulares" }));
  await queue.getByText(protocol).first().click();
  const panel = page.getByRole("dialog", { name: `Pedido ${protocol}` });
  await expect(panel).toBeVisible();
  return panel;
}

async function openPrivacyTab(page: Page) {
  await openRoute(page, "/dashboard/contatos");
  const list = page.getByRole("table", { name: "Clientes" }).or(page.getByRole("list", { name: "Clientes" }));
  await list.getByText("Maria Souza").first().click();
  const panel = page.getByRole("dialog", { name: "Maria Souza" });
  await expect(panel).toBeVisible();
  await panel.getByRole("tab", { name: "Privacidade" }).click();
  return panel;
}

test.describe("F2-H4 — LGPD do titular (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("registrar pedido, confirmação forte, 409 de título em aberto e anonimização com guarda legal", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Jornada completa no projeto desktop; 390 px tem teste próprio.");
    const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
    const state = newState();
    await mockLgpdApi(page, state);

    const panel = await openPrivacyTab(page);
    await expect(panel.getByText("Nenhum pedido deste titular ainda.")).toBeVisible();
    await capture(page, testInfo, "h4-01-aba-privacidade-vazia");

    // Registrar: protocolo e prazo de 15 dias; chave de idempotência no corpo.
    await panel.getByRole("button", { name: "Registrar pedido" }).click();
    await panel.getByRole("button", { name: "Registrar", exact: true }).click();
    await expect(panel.getByLabel("Tipo de pedido")).toBeFocused();
    await expect(panel.getByText("Escolha o tipo de pedido.")).toBeVisible();
    expect(state.posts).toHaveLength(0);
    await panel.getByLabel("Tipo de pedido").selectOption("anonimizacao");
    await panel.getByLabel("Canal").selectOption("whatsapp");
    await panel.getByRole("button", { name: "Registrar", exact: true }).click();
    await expect(panel.getByRole("status")).toContainText("LGPD-2026-000123");
    await expect(panel.getByRole("status")).toContainText("17/12/2026");
    expect(state.posts[0]?.body).toMatchObject({ requesterName: "Maria Souza", type: "anonimizacao", channel: "whatsapp", partyId: MARIA.id });
    expect(String(state.posts[0]?.body.idempotencyKey)).toMatch(/^lgpd_/u);
    await expectNoAxe(page, '[role="dialog"]');
    await capture(page, testInfo, "h4-02-pedido-registrado");

    // Confirmação forte: só o protocolo exato libera.
    await panel.getByRole("button", { name: "Anonimizar pelo pedido LGPD-2026-000123" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Anonimizar Maria Souza?" });
    await expect(dialog.getByRole("list", { name: "O que será apagado" })).toContainText("telefones");
    await expect(dialog.getByRole("list", { name: "O que a lei manda guardar" })).toContainText("5 anos");
    const confirm = dialog.getByRole("button", { name: "Anonimizar definitivamente" });
    const typed = dialog.getByLabel("Digite o protocolo LGPD-2026-000123 para confirmar");
    await typed.fill("LGPD-2026-00012");
    await expect(confirm).toBeDisabled();
    await typed.fill("LGPD-2026-000123");
    await expect(confirm).toBeEnabled();
    await expectNoAxe(page, '[role="alertdialog"]');
    await capture(page, testInfo, "h4-03-confirmacao-forte");

    // Título em aberto: 409 em português simples, nada fecha.
    await confirm.click();
    await expect(dialog.getByRole("alert")).toHaveText("Há valores em aberto. Quite ou cancele antes.");
    expect(state.posts[1]).toMatchObject({ path: `/api/parties/${MARIA.id}/anonymize`, body: { requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", confirm: true } });
    await capture(page, testInfo, "h4-04-titulo-em-aberto");

    // Título quitado: anonimiza; resultado e ficha com a guarda legal.
    state.openReceivables = false;
    await confirm.click();
    await expect(dialog.getByRole("status")).toContainText("Titular anonimizado LGPD-2026-000123");
    await expect(dialog.getByRole("status")).toContainText("31/12/2031");
    await capture(page, testInfo, "h4-05-anonimizado");
    await dialog.getByRole("button", { name: "Fechar" }).click();
    const after = page.getByRole("dialog", { name: "Titular anonimizado LGPD-2026-000123" });
    await expect(after.getByText(/anonimizado a pedido do titular/u)).toContainText("31/12/2031");
    await expect(after.getByRole("button", { name: "Excluir" })).toHaveCount(0);
    await expect(after.getByRole("button", { name: "Editar" })).toHaveCount(0);
    await capture(page, testInfo, "h4-06-ficha-anonimizada");
    expect(state.posts.filter((post) => post.path.endsWith("/anonymize"))).toHaveLength(2);
    expect(external).toEqual([]);
  });

  test("390 px: aba Privacidade e confirmação sem rolagem lateral", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Largura controlada no Chromium.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
    const state = newState();
    state.requests.push(request({ type: "eliminacao", daysToDue: 1, dueSoon: true }));
    await mockLgpdApi(page, state);

    const panel = await openPrivacyTab(page);
    await expect(panel.getByRole("list", { name: "Pedidos deste titular" })).toContainText("Vence em até 3 dias");
    await expectNoHorizontalOverflow(page);
    await capture(page, testInfo, "h4-07-390-aba");
    await panel.getByRole("button", { name: "Anonimizar pelo pedido LGPD-2026-000123" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Anonimizar Maria Souza?" });
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(Math.round((box?.x ?? -1) + (box?.width ?? 999))).toBeLessThanOrEqual(390);
    await expectNoHorizontalOverflow(page);
    await capture(page, testInfo, "h4-08-390-confirmacao");
    expect(external).toEqual([]);
  });

  test("fila de pedidos: destaque de quem vence em até 3 dias e recusa com motivo", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
    const state = newState();
    state.requests.push(
      request({ id: "r-vencendo", protocol: "LGPD-2026-000120", requesterName: "Ana Lima", type: "eliminacao", daysToDue: 1, dueSoon: true }),
      request({ id: "r-tranquilo", protocol: "LGPD-2026-000123", requesterName: "Carla Dias", type: "acesso", daysToDue: 12, dueSoon: false }),
    );
    await mockLgpdApi(page, state);

    await openRoute(page, FILA);
    await expect(page.getByRole("heading", { level: 1, name: "Pedidos de titulares (LGPD)" })).toBeVisible();
    const table = page.getByRole("table", { name: "Pedidos de titulares" });
    await expect(table.getByRole("row").nth(1)).toContainText("Vence em até 3 dias");
    await expect(table.getByRole("row").nth(2)).not.toContainText("Vence em até 3 dias");
    await expectNoAxe(page);
    await capture(page, testInfo, "h4-09-fila", true);

    await page.getByRole("checkbox", { name: "Só os que vencem em até 3 dias" }).check();
    await expect(table.getByRole("row")).toHaveCount(2);

    await table.getByText("LGPD-2026-000120").click();
    const panel = page.getByRole("dialog", { name: "Pedido LGPD-2026-000120" });
    await panel.getByRole("button", { name: "Recusar LGPD-2026-000120" }).click();
    const refuse = page.getByRole("alertdialog", { name: "Recusar o pedido LGPD-2026-000120" });
    await refuse.getByLabel("Motivo da recusa").fill("Não foi possível confirmar a identidade.");
    await refuse.getByRole("button", { name: "Recusar pedido" }).click();
    await expect(refuse).toHaveCount(0);
    expect(state.posts.at(-1)).toEqual({ path: "/api/privacy/subject-requests/r-vencendo/refuse", body: { reason: "Não foi possível confirmar a identidade." } });
    await capture(page, testInfo, "h4-10-fila-recusado");
    expect(external).toEqual([]);
  });

  test("itens em dúvida: \"Não é, manter\" e \"É desta pessoa, apagar\" decidem e encerram o pedido", async ({ page }, testInfo) => {
    const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
    const state = newState();
    state.doubts = [TALK, NEAR, UNREADABLE];
    state.requests.push(request({ type: "eliminacao", status: "em_andamento", pendingDoubts: 3 }));
    await mockLgpdApi(page, state);
    const doubtsPath = "/api/privacy/subject-requests/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/doubts";

    await openRoute(page, FILA);
    await expect(page.getByText("1 apagamento está incompleto")).toBeVisible();
    // Pedido com dúvida está "em andamento": não aparece em "Em aberto", e o aviso leva até ele.
    await page.getByRole("button", { name: "Ver os incompletos" }).click();
    const panel = await openQueueRequest(page, "LGPD-2026-000123");
    const list = panel.getByRole("list", { name: "Falta decidir 3 itens que podem ser desta pessoa" });
    await expect(list.getByRole("listitem")).toHaveCount(3);
    // Regra: com item em dúvida ninguém conclui nem recusa à mão.
    await expect(panel.getByRole("button", { name: /^(Concluir|Recusar) /u })).toHaveCount(0);
    await expectNoAxe(page, '[role="dialog"]');
    await expectNoHorizontalOverflow(page);
    await capture(page, testInfo, `seg13-01-duvidas-${testInfo.project.name}`);

    await list.getByRole("button", { name: /^Não é, manter: Conversa com Rosa/u }).click();
    await expect(panel.getByRole("list", { name: "Falta decidir 2 itens que podem ser desta pessoa" }).getByRole("listitem")).toHaveCount(2);
    expect(state.posts).toEqual([{ path: `${doubtsPath}/d-parecido`, body: { decision: "manter" } }]);

    // Seguir sem o número pede um segundo passo: o primeiro clique e o "Voltar" não enviam nada.
    const skip = panel.getByRole("button", { name: /^Não sei o número, seguir sem ele: Telefone 98765/u });
    await skip.click();
    await expect(panel.getByText(/As conversas do telefone 98765 não serão procuradas/u)).toBeFocused();
    await panel.getByRole("button", { name: "Voltar" }).click();
    await expect(skip).toBeFocused();
    await skip.click();
    expect(state.posts).toHaveLength(1);
    await capture(page, testInfo, `seg13-04-sem-numero-${testInfo.project.name}`);
    await panel.getByRole("button", { name: /^Seguir sem procurar: Telefone 98765/u }).click();
    await expect(panel.getByRole("list", { name: "Falta decidir 1 item que pode ser desta pessoa" }).getByRole("listitem")).toHaveCount(1);
    expect(state.posts.slice(1)).toEqual([{ path: `${doubtsPath}/d-telefone`, body: { decision: "manter" } }]);

    // Apagar pede confirmação: o primeiro clique e o "Voltar" não enviam nada.
    const erase = panel.getByRole("button", { name: /^É desta pessoa, apagar: Conversa com Marina/u });
    await erase.click();
    await panel.getByRole("button", { name: "Voltar" }).click();
    await erase.click();
    expect(state.posts).toHaveLength(2);
    await capture(page, testInfo, `seg13-02-confirmar-${testInfo.project.name}`);
    await panel.getByRole("button", { name: /^Apagar para sempre/u }).click();
    await expect(page.getByText("Pedido concluído", { exact: true })).toBeVisible();
    await expect(panel.getByRole("list", { name: /^Falta decidir/u })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /^(Concluir|Recusar) /u })).toHaveCount(0);
    expect(state.posts.slice(2)).toEqual([{ path: `${doubtsPath}/d-conversa`, body: { decision: "apagar" } }]);
    expect(external).toEqual([]);
  });

  for (const { open, field, confirm, shot } of [
    { open: "Concluir", field: "Resposta dada ao titular", confirm: "Concluir pedido", shot: "seg13-03-409" },
    { open: "Recusar", field: "Motivo da recusa", confirm: "Recusar pedido", shot: "seg13-05-409-recusar" },
  ]) {
    test(`${open.toLowerCase()} com item que ficou em dúvida responde 409 e o painel mostra o que decidir, sem recarregar`, async ({ page }, testInfo) => {
      const external = await prepareOwnerSession(page.context(), apiUrl, "comercio");
      const state = newState();
      state.doubtsOnComplete = [TALK];
      state.requests.push(request({ type: "eliminacao" }));
      await mockLgpdApi(page, state);

      await openRoute(page, FILA);
      const panel = await openQueueRequest(page, "LGPD-2026-000123");
      await page.evaluate(() => { (window as unknown as { semRecarga: boolean }).semRecarga = true; });
      await panel.getByRole("button", { name: `${open} LGPD-2026-000123` }).click();
      const dialog = page.getByRole("alertdialog", { name: `${open} o pedido LGPD-2026-000123` });
      await dialog.getByLabel(field).fill("Texto SINTETICO.");
      await dialog.getByRole("button", { name: confirm }).click();
      await expect(dialog.getByRole("alert")).toContainText("Falta decidir 1 item(ns) em dúvida deste pedido");
      await capture(page, testInfo, `${shot}-${testInfo.project.name}`);
      await dialog.getByRole("button", { name: "Cancelar" }).click();

      await expect(panel.getByRole("list", { name: "Falta decidir 1 item que pode ser desta pessoa" })).toContainText("Conversa com Marina");
      // O aviso do topo leva ao pedido em qualquer filtro: tem de aparecer logo depois da recusa do servidor.
      await expect(page.getByText("1 apagamento está incompleto")).toBeVisible();
      await expect(panel.getByRole("button", { name: /^(Concluir|Recusar) /u })).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { semRecarga?: boolean }).semRecarga)).toBe(true);
      expect(state.requests[0]!.status).toBe("em_andamento");
      expect(external).toEqual([]);
    });
  }
});
