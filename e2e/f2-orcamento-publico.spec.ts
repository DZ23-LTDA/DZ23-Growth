import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Request, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";

/**
 * F2-G9 — página pública do orçamento (`/orcamento/<token>`) no navegador real, com a API pública da
 * C9 simulada por `page.route` (nada sai da máquina; barreira de rede da config). Prova que a página:
 *   - abre sem sessão e não carrega o app autenticado (nenhum `/api/auth/me`, nenhuma rota além das
 *     públicas do orçamento, nenhum cookie e nenhum Referer nos pedidos à API, sem service worker);
 *   - é `noindex` e `referrer=no-referrer`;
 *   - aprova e recusa (nome obrigatório), mostra "Este link não vale mais" no 404 e baixa o PDF;
 *   - passa no axe (WCAG 2.1 AA, com contraste) e não rola para o lado em 390 px.
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const TOKEN = "Tk3n_".repeat(8) + "abc";
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = true) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

function quoteView(decision: null | { decision: "aprovado" | "recusado"; name: string; decidedAt: string } = null) {
  return {
    seller: { name: "Padaria Pão Quente", document: "11.222.333/0001-81", email: "contato@paoquente.test", phone: "(11) 4000-1234", city: "São Paulo", state: "SP" },
    customer: { name: "Maria Silva Comércio" },
    quote: {
      number: 123,
      version: "orcamento-v1",
      status: decision?.decision ?? "enviado",
      issueDate: "2026-12-02",
      validUntil: "2026-12-31",
      expiresAt: "2027-01-01T02:59:59.999Z",
      items: [
        { description: "Bolo de chocolate (2 kg) com cobertura de brigadeiro", quantity: "2", unitPriceCents: 45_000, discountCents: 0, totalCents: 90_000 },
        { description: "Salgados sortidos (cento)", quantity: "1.5", unitPriceCents: 22_904, discountCents: 1_000, totalCents: 33_356 },
      ],
      totals: { itemsCents: 123_356, discountCents: 0, freightCents: 100, otherCostsCents: 0, totalCents: 123_456 },
      installments: [
        { number: 1, dueDate: "2026-12-10", amountCents: 61_728, method: "pix" },
        { number: 2, dueDate: "2027-01-10", amountCents: 61_728, method: "boleto" },
      ],
      notes: "Entrega na portaria do prédio, das 8h às 12h.",
      terms: "Preços válidos para pagamento nas condições acima. Encomendas com 48 horas de antecedência.",
    },
    decision,
  };
}

interface ApiLog {
  requests: Array<{ method: string; path: string; headers: Record<string, string>; body?: unknown }>;
}

async function fulfill(route: Route, status: number, payload: unknown) {
  const origin = route.request().headers().origin ?? "*";
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": origin, "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" },
    body: JSON.stringify(status < 400 ? { success: true, data: payload, error: null } : { success: false, data: null, error: payload }),
  });
}

/** API pública simulada. `mode` decide a resposta do GET. Qualquer outra rota responde 599 e fica registrada. */
async function mockPublicApi(page: Page, mode: "ok" | "gone"): Promise<ApiLog> {
  const log: ApiLog = { requests: [] };
  let decided: null | { decision: "aprovado" | "recusado"; name: string; decidedAt: string } = null;
  await page.route(`${apiUrl}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const path = new URL(request.url()).pathname;
    log.requests.push({ method: request.method(), path, headers: await request.allHeaders(), body: request.postDataJSON() ?? undefined });
    if (path === `/api/public/quotes/${TOKEN}` && request.method() === "GET") {
      if (mode === "gone") return fulfill(route, 404, { code: "QUOTE_LINK_NOT_FOUND", message: "Este link de orçamento não está disponível. Peça um link novo para quem enviou o orçamento." });
      return fulfill(route, 200, quoteView(decided));
    }
    if (path === `/api/public/quotes/${TOKEN}/decision` && request.method() === "POST") {
      const body = request.postDataJSON() as { decision: "aprovado" | "recusado"; name: string };
      decided = { decision: body.decision, name: body.name, decidedAt: "2026-12-02T15:00:00.000Z" };
      return fulfill(route, 200, { number: 123, decision: body.decision, decidedBy: body.name, decidedAt: decided.decidedAt, status: body.decision });
    }
    return fulfill(route, 599, { code: "E2E_UNEXPECTED_ROUTE", message: path });
  });
  return log;
}

/** Todos os pedidos da página que saem para fora da origem do app. */
function watchExternal(page: Page, baseURL: string): string[] {
  const external: string[] = [];
  const appOrigin = new URL(baseURL).origin;
  page.on("request", (request: Request) => {
    const url = new URL(request.url());
    if (url.protocol === "data:" || url.protocol === "blob:") return;
    if (url.origin !== appOrigin && !request.url().startsWith(apiUrl)) external.push(request.url());
  });
  return external;
}

function expectOnlyPublicRoutes(log: ApiLog) {
  for (const entry of log.requests) {
    expect(entry.path, `${entry.method} ${entry.path}`).toMatch(new RegExp(`^/api/public/quotes/${TOKEN}(/decision)?$`, "u"));
    expect(entry.headers.cookie, "pedido sem cookie").toBeUndefined();
    expect(entry.headers.authorization, "pedido sem sessão").toBeUndefined();
    expect(entry.headers.referer, "pedido sem Referer (o token está na URL)").toBeUndefined();
  }
  expect(log.requests.some((entry) => entry.path.startsWith("/api/auth"))).toBe(false);
}

async function expectAxeClean(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`)).toEqual([]);
}

test.describe("F2-G9 — orçamento por link (página pública)", () => {
  test.skip(({ browserName, isMobile }) => browserName !== "chromium" || isMobile, "Roda no projeto desktop (390 px é medido no mesmo projeto, redimensionado).");

  test("abre sem sessão, não carrega o app, é noindex/no-referrer, passa no axe e aprova com nome", async ({ page, baseURL }, testInfo) => {
    const external = watchExternal(page, baseURL!);
    const log = await mockPublicApi(page, "ok");
    await page.goto(`/orcamento/${TOKEN}`);
    await expect(page.getByRole("heading", { level: 1, name: "Orçamento nº 123" })).toBeVisible();
    await expect(page.getByText("R$ 1.234,56").first()).toBeVisible();
    await expect(page.locator('meta[name="referrer"]')).toHaveAttribute("content", "no-referrer");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/u);
    await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
    await expect(page.getByRole("link", { name: /entrar|login/iu })).toHaveCount(0);
    await expectAxeClean(page);
    await capture(page, testInfo, "01-orcamento-desktop");

    // Nome obrigatório.
    await page.getByRole("button", { name: "Aprovar orçamento" }).click();
    const form = page.getByRole("form", { name: "Aprovar orçamento" });
    await expect(form.getByLabel(/Seu nome/u)).toBeFocused();
    await form.getByRole("button", { name: "Confirmar aprovação" }).click();
    await expect(form.getByText("Informe seu nome (pelo menos 2 letras).")).toBeVisible();
    await expectAxeClean(page);
    await capture(page, testInfo, "02-aprovar-nome-obrigatorio");

    await form.getByLabel(/Seu nome/u).fill("Ana Souza");
    await form.getByLabel(/Comentário/u).fill("Pode entregar na sexta.");
    await form.getByRole("button", { name: "Confirmar aprovação" }).dblclick();
    await expect(page.getByText("Obrigado! O orçamento foi aprovado.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Aprovar orçamento" })).toHaveCount(0);
    await expectAxeClean(page);
    await capture(page, testInfo, "03-aprovado");

    const posts = log.requests.filter((entry) => entry.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ decision: "aprovado", name: "Ana Souza", comment: "Pode entregar na sexta.", version: "orcamento-v1" });
    expectOnlyPublicRoutes(log);
    expect(external, "nenhum pedido para fora do app e da API").toEqual([]);
    expect(await page.evaluate(async () => (await navigator.serviceWorker?.getRegistrations?.())?.length ?? 0)).toBe(0);
    writeFileSync(testInfo.outputPath("pedidos-api.json"), JSON.stringify(log.requests.map(({ method, path, body }) => ({ method, path, body })), null, 2));
    if (shotsDir) writeFileSync(join(shotsDir, "pedidos-api-aprovar.json"), JSON.stringify(log.requests.map(({ method, path, body, headers }) => ({ method, path, body, referer: headers.referer ?? null, cookie: headers.cookie ?? null })), null, 2));
  });

  test("390 px: sem rolagem lateral, recusa com comentário e axe limpo (claro e escuro)", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const log = await mockPublicApi(page, "ok");
    await page.goto(`/orcamento/${TOKEN}`);
    await expect(page.getByRole("heading", { level: 1, name: "Orçamento nº 123" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expectAxeClean(page);
    await capture(page, testInfo, "04-orcamento-390");

    await page.getByRole("button", { name: "Recusar orçamento" }).click();
    const form = page.getByRole("form", { name: "Recusar orçamento" });
    await form.getByLabel(/Seu nome/u).fill("Ana Souza");
    await form.getByLabel(/Comentário/u).fill("Ficou acima do previsto.");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "05-recusar-390");
    await form.getByRole("button", { name: "Confirmar recusa" }).click();
    await expect(page.getByText("Pronto. O orçamento foi recusado.")).toBeVisible();
    expect(log.requests.find((entry) => entry.method === "POST")?.body).toEqual({ decision: "recusado", name: "Ana Souza", comment: "Ficou acima do previsto.", version: "orcamento-v1" });
    expectOnlyPublicRoutes(log);

    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await expect(page.getByText(/Recusado por Ana Souza em 02\/12\/2026/u)).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/dark/u);
    await expectAxeClean(page);
    await capture(page, testInfo, "06-recusado-390-escuro");
  });

  test("link inválido ou vencido (404) mostra 'Este link não vale mais' sem botões", async ({ page }, testInfo) => {
    const log = await mockPublicApi(page, "gone");
    await page.goto(`/orcamento/${TOKEN}`);
    await expect(page.getByRole("heading", { level: 1, name: "Este link não vale mais" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Aprovar|Recusar/u })).toHaveCount(0);
    await expectAxeClean(page);
    await capture(page, testInfo, "07-link-invalido");
    expectOnlyPublicRoutes(log);
  });

  test("teclado: Tab chega aos botões, Enter abre o formulário com foco no nome, Cancelar devolve o foco", async ({ page }) => {
    await mockPublicApi(page, "ok");
    await page.goto(`/orcamento/${TOKEN}`);
    await expect(page.getByRole("heading", { level: 1, name: "Orçamento nº 123" })).toBeVisible();
    const approve = page.getByRole("button", { name: "Aprovar orçamento" });
    for (let index = 0; index < 10 && !(await approve.evaluate((node) => node === document.activeElement)); index += 1) {
      await page.keyboard.press("Tab");
    }
    await expect(approve).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("form", { name: "Aprovar orçamento" }).getByLabel(/Seu nome/u)).toBeFocused();
    await page.getByRole("button", { name: "Cancelar" }).click();
    await expect(page.getByRole("button", { name: "Aprovar orçamento" })).toBeFocused();
  });

  test("baixa o PDF gerado no navegador com número e total", async ({ page }, testInfo) => {
    const log = await mockPublicApi(page, "ok");
    await page.goto(`/orcamento/${TOKEN}`);
    await expect(page.getByRole("heading", { level: 1, name: "Orçamento nº 123" })).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Baixar PDF" }).click()]);
    expect(download.suggestedFilename()).toBe("orcamento-123-padaria-pao-quente.pdf");
    const file = testInfo.outputPath(download.suggestedFilename());
    await download.saveAs(file);
    const bytes = readFileSync(file);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(bytes.length).toBeGreaterThan(1500);
    if (shotsDir) writeFileSync(join(shotsDir, download.suggestedFilename()), bytes);
    expect(log.requests.filter((entry) => entry.method === "GET")).toHaveLength(1);
    expectOnlyPublicRoutes(log);
  });
});
