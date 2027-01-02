import { expect, type BrowserContext, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import { POS_PATH, createTerminal, openPayment, openShift, scan } from "./helpers/f5-caixa";
import { createLocation, createProduct, gtin13, manualEntry } from "./helpers/f5-cadastros";
import {
  F6_ENABLED, F6_SKIP_REASON, closePeople, control, dbNumber, dbSelect, expectNoSideScroll, expectTotal, newCompany, openPerson, openReport, openRoute, plain, record,
  setServerClock, settings, shot, type F6Company, type Person,
} from "./helpers/f6-aceite";

/**
 * F6-J2 — caminhos do caixa criados nas ondas finais: (1) comprovante, segunda via e trilha; (2) venda feita sem internet, que conta no
 * dia em que SOBE (R-F6-57) e aparece com as duas datas. Aqui a API usa o relógio REAL: `created_at` da venda é do banco.
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, null); await page.close(); });

const P = { name: "Parafuso inox SINTETICO", sku: "PARAF-F6", price: "10,00", ncm: "73181500", gtin: gtin13("789000000901") };
const local = (iso: string, timeZone: string) => new Intl.DateTimeFormat("pt-BR", { timeZone, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)).replace(",", "");
type Sale = { id: string; feita: string; recebida: string; dia: string };
const sales = (page: Page, company: F6Company) => dbSelect<Sale>(page, company, `SELECT id::text AS id, business_date::text AS dia, to_char(coalesce(sold_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS feita,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recebida FROM public.pos_sales ORDER BY created_at`);
const receipts = (page: Page, company: F6Company) => dbSelect<{ action: string; via: number; papel: string }>(page, company,
  "SELECT action, (changes->'via'->>1)::int AS via, changes->'papel'->>1 AS papel FROM public.audit_trail WHERE action IN ('pos.receipt.printed', 'pos.receipt.reprinted') ORDER BY occurred_at");

/** O navegador sem janela não tem impressora: o `print()` do quadro do comprovante guarda o que iria para o papel. */
const capturePrints = (context: BrowserContext) => context.addInitScript(() => {
  if (window.top !== window) return;
  const papers: string[] = [];
  (window as unknown as { __papers: string[] }).__papers = papers;
  const original = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow")!;
  Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", { configurable: true, get(this: HTMLIFrameElement) {
    const frame = original.get!.call(this) as Window | null;
    if (frame && this.title === "Impressão do comprovante") frame.print = () => { papers.push(frame.document.documentElement.outerHTML); frame.dispatchEvent(new Event("afterprint")); };
    return frame;
  } });
});
const lastPaper = (page: Page) => page.evaluate(() => (window as unknown as { __papers: string[] }).__papers.at(-1) ?? "");

async function stockAndTerminal(page: Page) {
  await createLocation(page, { name: "Loja SINTETICO", code: "L1", defaultForSales: true });
  await createProduct(page, P);
  await manualEntry(page, { product: P.name, location: "Loja SINTETICO", qty: "50", totalCost: "250,00", reason: "Saldo inicial SINTETICO" });
  await createTerminal(page, { name: "Caixa 1", code: "CX1" });
}
async function pay(page: Page, amount: string) {
  const dialog = await openPayment(page);
  await dialog.getByLabel("Forma 1", { exact: true }).selectOption("dinheiro");
  await dialog.getByLabel("Valor da forma 1").fill(amount);
  await dialog.getByRole("button", { name: "Finalizar venda" }).click();
  const done = page.getByRole("status", { name: "Venda concluída" });
  await expect(done).toBeVisible();
  return done;
}

test("ponto 1: comprovante, segunda via, conteúdo e trilha", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-comprov", info);
  // O computador está em Tóquio e a empresa em Manaus: a hora do papel tem de ser a da empresa.
  const dono = await openPerson(browser, info, company, "dono", { now: null, timezoneId: "Asia/Tokyo", prepare: capturePrints });
  const { page } = dono;
  await settings(dono, company, "America/Manaus");
  await stockAndTerminal(page);
  await openShift(page, "100,00");
  await scan(page, P.gtin, 3);
  const done = await pay(page, "50,00");
  await expect(done).toContainText("Troco: R$ 20,00");
  await done.getByRole("button", { name: "Ver comprovante (F9)" }).click();
  const dialog = page.getByRole("dialog", { name: "Comprovante da venda" });
  const paper = dialog.getByRole("article", { name: "Comprovante da venda" });
  const [sale] = await sales(probe, company);
  for (const text of [company.name, "NÃO É DOCUMENTO FISCAL", local(sale!.feita, "America/Manaus"), P.name, "R$ 30,00", "Dinheiro", "Troco", "R$ 20,00", "Não substitui a nota fiscal"]) await expect(paper).toContainText(text);
  const shown = await plain(paper);
  expect(shown).not.toMatch(/custo/iu);
  expect(shown).not.toContain("SEGUNDA VIA");
  expect(shown).not.toContain(local(sale!.feita, "Asia/Tokyo"));
  await expectNoSideScroll(page);
  await shot(dono, info, "comprovante", true);

  await dialog.getByRole("button", { name: "Imprimir", exact: true }).click();
  const again = dialog.getByRole("button", { name: "Imprimir segunda via" });
  await expect(again).toBeVisible();
  expect(await lastPaper(page)).not.toContain("SEGUNDA VIA");
  let copies = 1;
  for (const [label, key] of [["Bobina 58 mm", "58mm"], ["Folha comum (A4)", "a4"]] as const) {
    await dialog.getByLabel(label).check();
    await again.click();
    copies += 1;
    await expect.poll(async () => (await receipts(probe, company)).length).toBe(copies);
    await expect.poll(() => lastPaper(page)).toContain(`rcpt-${key}`);
    expect(await lastPaper(page)).toContain("SEGUNDA VIA");
  }
  await shot(dono, info, "comprovante-segunda-via");
  const trail = await receipts(probe, company);
  expect(trail).toEqual([{ action: "pos.receipt.printed", via: 1, papel: "80mm" }, { action: "pos.receipt.reprinted", via: 2, papel: "58mm" }, { action: "pos.receipt.reprinted", via: 3, papel: "a4" }]);
  await page.keyboard.press("Escape");
  await openRoute(page, `${POS_PATH}?aba=vendas`);
  await page.getByRole("button", { name: /^Comprovante da venda de/u }).click();
  await expect(dialog.getByRole("article")).toContainText("SEGUNDA VIA");
  record(info, "comprovante", { venda: sale, papel: shown, trilha: trail });
  await closePeople([dono], info, company);
});

test("ponto 2: venda sem internet de ontem conta no dia em que subiu, com as duas datas na lista", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-offline", info, ["operador"]);
  const dono = await openPerson(browser, info, company, "dono", { now: null });
  await stockAndTerminal(dono.page);
  await openRoute(dono.page, "/dashboard/configuracoes/caixa");
  await dono.page.getByRole("checkbox", { name: "Venda sem internet" }).check();
  await dono.page.getByRole("button", { name: "Salvar configurações" }).click();
  await expect(dono.page.getByText("Configurações do caixa salvas.")).toBeVisible();

  // O aparelho do caixa vive ONTEM (o relógio do navegador); o turno é levado para antes da venda, como seria de verdade.
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const caixa: Person = await openPerson(browser, info, company, "operador", { now: yesterday });
  const { page } = caixa;
  await openShift(page, "100,00");
  await control(probe, "/semear", { company: company.key, statements: [["UPDATE public.pos_cash_registers SET opened_at = opened_at - interval '26 hours' WHERE company_id = $1", [company.companyId]]] });
  await page.reload();
  await expect.poll(() => dbNumber(probe, company, "SELECT count(*)::text AS n FROM public.pos_devices"), { timeout: 60_000 }).toBe(1);
  await expect(page.getByLabel("Código de barras ou SKU")).toBeVisible();
  await page.waitForLoadState("networkidle");

  await caixa.context.setOffline(true);
  await expect(page.getByRole("status").filter({ hasText: /^Sem internet/u })).toBeVisible({ timeout: 60_000 });
  await scan(page, P.gtin, 2);
  const done = await pay(page, "20,00");
  await expect(done).toContainText("Venda guardada na fila deste aparelho.");
  await shot(caixa, info, "sem-internet-guardada");
  expect(await sales(probe, company)).toHaveLength(0);
  await caixa.context.setOffline(false);
  await expect.poll(async () => (await sales(probe, company)).length, { timeout: 120_000 }).toBe(1);

  const [sale] = await sales(probe, company);
  const zone = "America/Sao_Paulo";
  const [made, received] = [local(sale!.feita, zone), local(sale!.recebida, zone)];
  expect(made.slice(0, 10), "feita ontem").not.toBe(received.slice(0, 10));
  expect(sale!.dia.split("-").reverse().join("/"), "conta no dia em que subiu").toBe(received.slice(0, 10));
  expect(await dbNumber(probe, company, "SELECT round(sum(-quantity) * 1000)::bigint::text AS n FROM public.inventory_stock_movements WHERE movement_type = 'pos_sale'"), "uma baixa só").toBe(2_000);

  await openRoute(page, `${POS_PATH}?aba=vendas`);
  const main = page.locator("main");
  await expect(main).toContainText(`Recebida em ${received}`);
  await expect(main).toContainText(`Feita sem internet em ${made}`);
  await expect(page.getByText(/vendas? esperando internet/u), "a fila do aparelho esvazia depois de subir").toHaveCount(0, { timeout: 90_000 });
  await shot(caixa, info, "sem-internet-duas-datas", true);
  await page.getByRole("button", { name: /^Comprovante da venda de/u }).click();
  await expect(page.getByRole("dialog", { name: "Comprovante da venda" }).getByRole("article"), "o papel mostra a hora real da venda").toContainText(made);

  await openReport(dono.page, "vendas", "Vendas por canal");
  await dono.page.getByLabel("Período", { exact: true }).selectOption({ label: "Hoje" });
  await expectTotal(dono.page, "Faturamento", "R$ 20,00");
  await dono.page.getByLabel("Período", { exact: true }).selectOption({ label: "Ontem" });
  await expectTotal(dono.page, "Faturamento", "R$ 0,00");
  record(info, "sem-internet", { venda: sale, feita: made, recebida: received });
  // Sem rede o navegador não busca o logotipo (o teste roda sem o service worker, que o guardaria): é o único aviso aceito.
  caixa.consoleErrors.splice(0, caixa.consoleErrors.length, ...caixa.consoleErrors.filter((line) => !line.includes("net::ERR_INTERNET_DISCONNECTED")));
  await closePeople([dono, caixa], info, company);
});

for (const [place, path] of [["o caixa é reaberto", POS_PATH], ["só o Início é aberto", "/dashboard"]] as const) test(`J2-D16: venda guardada sem internet sobe sozinha quando ${place} com internet`, async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-fila", info, ["operador"]);
  const dono = await openPerson(browser, info, company, "dono", { now: null });
  await stockAndTerminal(dono.page);
  await openRoute(dono.page, "/dashboard/configuracoes/caixa");
  await dono.page.getByRole("checkbox", { name: "Venda sem internet" }).check();
  await dono.page.getByRole("button", { name: "Salvar configurações" }).click();
  await expect(dono.page.getByText("Configurações do caixa salvas.")).toBeVisible();

  const caixa = await openPerson(browser, info, company, "operador", { now: null });
  await openShift(caixa.page, "100,00");
  await caixa.page.reload();
  await expect.poll(() => dbNumber(probe, company, "SELECT count(*)::text AS n FROM public.pos_devices"), { timeout: 60_000 }).toBe(1);
  await expect(caixa.page.getByLabel("Código de barras ou SKU")).toBeVisible();
  await caixa.page.waitForLoadState("networkidle");
  await caixa.context.setOffline(true);
  await expect(caixa.page.getByRole("status").filter({ hasText: /^Sem internet/u })).toBeVisible({ timeout: 60_000 });
  await scan(caixa.page, P.gtin, 2);
  await expect(await pay(caixa.page, "20,00")).toContainText("Venda guardada na fila deste aparelho.");

  // A pessoa fecha a página ainda sem internet e abre o sistema de novo quando ela já voltou.
  await caixa.page.close();
  await caixa.context.setOffline(false);
  const page = await caixa.context.newPage();
  await openRoute(page, path);
  await expect.poll(async () => (await sales(probe, company)).length, { message: "a venda sobe sozinha, sem ninguém pedir", timeout: 90_000 }).toBe(1);
  if (path !== POS_PATH) await openRoute(page, POS_PATH);
  await expect(page.getByLabel("Código de barras ou SKU")).toBeVisible();
  await expect(page.getByText(/vendas? esperando internet/u), "a fila do aparelho esvazia").toHaveCount(0, { timeout: 60_000 });
  expect(await sales(probe, company), "uma venda só").toHaveLength(1);
  await shot({ ...caixa, page }, info, path === POS_PATH ? "sem-internet-reaberto" : "sem-internet-pelo-inicio");
  caixa.consoleErrors.splice(0, caixa.consoleErrors.length, ...caixa.consoleErrors.filter((line) => !line.includes("net::ERR_INTERNET_DISCONNECTED")));
  await closePeople([dono, caixa], info, company);
});
