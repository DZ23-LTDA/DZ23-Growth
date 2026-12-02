import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";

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
 * de titulares) roda quando a rota estiver ligada no `router.tsx` (arquivo de junção do coordenador).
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
}

function newState(): State {
  return { requests: [], posts: [], openReceivables: true, anonymized: false };
}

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
      const items = state.requests.filter((item) => (!status || item.status === status) && (!partyId || item.partyId === partyId) && (!due || item.dueSoon === true));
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
    if (path.startsWith("/api/privacy/subject-requests/") && method === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.posts.push({ path, body });
      const id = path.split("/")[4];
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
    const router = readFileSync(join(process.cwd(), "src", "app", "router.tsx"), "utf8");
    test.skip(!router.includes("configuracoes/privacidade-titulares"), "Aguardando a rota no router.tsx (junção do coordenador, F2-H4).");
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
});
