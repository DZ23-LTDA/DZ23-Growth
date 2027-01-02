import { expect, test } from "@playwright/test";

import { registerEstablishment } from "./helpers/f4-fiscal-setup";
import { cnpjWithCheckDigits, createLocation, createProduct, createSupplier, gtin13 } from "./helpers/f5-cadastros";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, api, closePeople, dbNumber, dbSelect, expectTotal, newCompany, openPerson, openReport, openRoute, plain, reaisOf, reconciles, record, rowWith, seed, setServerClock, shot,
} from "./helpers/f6-aceite";

/**
 * F6-J2 — as correções da revisão da fase, no navegador: devoluções e líquido em Vendas por canal, variação em linha própria, Saúde do
 * cliente com a caixa de entrada real e o aviso da devolução de compra de 2027. (Quem não vai receber o envio: f6-envio-agendado.)
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
const DEC = ["2026-12-01", "2026-12-21"];

test.describe("no relógio do plano", () => {
  test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

  test("Vendas: bruto, devoluções e líquido; ticket e margem pelo líquido; variação em linha própria", async ({ browser, page: probe }, info) => {
    const company = await newCompany(probe, "f6-devol", info);
    await seed(probe, company, "devolucoes");
    const db = (query: string) => dbNumber(probe, company, query, DEC);
    const sales = await db("SELECT round(sum(total) * 100)::bigint::text AS n FROM public.sales_documents WHERE kind = 'venda' AND status = 'confirmada' AND origin <> 'pdv' AND issue_date BETWEEN $1 AND $2");
    const pos = await db("SELECT sum(total_cents)::text AS n FROM public.pos_sales WHERE status = 'concluida' AND business_date BETWEEN $1 AND $2");
    const notes = await db("SELECT sum(document_cents)::text AS n FROM public.fiscal_documents WHERE origin_kind = 'devolucao' AND canonical_status = 'autorizada' AND fact_date BETWEEN $1 AND $2");
    // O mesmo valor pelo outro lado: o que o razão deduziu por competência (abatimento do título e crédito do cliente).
    const ledger = await db(`SELECT (-sum(e.amount_cents))::text AS n FROM public.fin_ledger_entries e JOIN public.fin_documents d ON d.id = e.document_id LEFT JOIN public.fin_settlements s ON s.id = e.settlement_id
      WHERE e.basis = 'competencia' AND e.entry_date BETWEEN $1 AND $2 AND (s.source = 'devolucao' OR d.origin = 'nota_fiscal')`);
    const cost = await db("SELECT (-sum(value_cents))::text AS n FROM public.inventory_stock_movements WHERE movement_type IN ('sale_output', 'pos_sale') AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $1 AND $2");
    expect({ sales, pos, notes, ledger, cost }).toEqual({ sales: 50_000, pos: 25_000, notes: 15_000, ledger: 15_000, cost: 15_000 });

    const dono = await openPerson(browser, info, company, "dono");
    const { page } = dono;
    await test.step("por canal", async () => {
      await openReport(page, "vendas", "Vendas por canal");
      await expectTotal(page, "Faturamento", reaisOf(75_000));
      await expectTotal(page, "Devoluções de vendas", reaisOf(15_000));
      await expectTotal(page, "Faturamento líquido de devoluções", reaisOf(60_000));
      await expectTotal(page, "Quantidade de vendas", "2");
      // 600,00 ÷ 2 = 300,00; pelo bruto seria 375,00.
      await expectTotal(page, "Ticket médio", reaisOf(30_000));
      const pdv = rowWith(page, "Vendas por canal", "PDV (caixa)");
      for (const value of [/R\$\s250,00/u, /R\$\s50,00/u, /R\$\s200,00/u]) await expect(pdv).toContainText(value);
      const direct = rowWith(page, "Vendas por canal", /R\$\s500,00/u);
      for (const value of [/R\$\s100,00/u, /R\$\s400,00/u]) await expect(direct).toContainText(value);
      await reconciles(page);
      await shot(dono, info, "vendas-devolucoes", true);
    });
    await test.step("por item: a Biblioteca soma por produto e a devolução fica só no total", async () => {
      await page.getByLabel("Agrupar por").selectOption("item");
      const shirt = rowWith(page, "Vendas por canal", "Camiseta SINTETICO");
      await expect(shirt).toHaveCount(1);
      await expect(shirt).toContainText(/R\$\s320,00/u);
      await expectTotal(page, "Devoluções de vendas", reaisOf(15_000));
      await shot(dono, info, "vendas-por-item");
    });
    await test.step("construtor, Vendas por item: cada variação na sua linha", async () => {
      await page.goto(`${REPORTS}?aba=meus-relatorios`);
      await page.getByRole("button", { name: "Novo relatório", exact: true }).click();
      await page.getByLabel("Nome do relatório").fill("Vendas por variação SINTETICO");
      await page.getByRole("radio", { name: /^Vendas por item/u }).check();
      await page.getByRole("group", { name: /^Agrupar por/u }).getByRole("checkbox", { name: "Produto", exact: true }).check();
      await page.getByRole("group", { name: /^Medidas/u }).getByRole("checkbox", { name: "Faturamento após descontos", exact: true }).check();
      await page.getByRole("button", { name: "Pré-visualizar" }).click();
      const rows = page.getByRole("region", { name: "Prévia" }).locator("tbody tr, li").filter({ hasText: "Camiseta SINTETICO" });
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: /tamanho: M/u })).toContainText(/R\$\s200,00/u);
      await expect(rows.filter({ hasText: /tamanho: G/u })).toContainText(/R\$\s120,00/u);
      await shot(dono, info, "construtor-variacao", true);
    });
    await test.step("indicadores: ticket 300,00 e margem 56,40 % da parte com custo (a mercadoria não voltou), com o que ficou de fora", async () => {
      // As camisetas (320,00) não têm custo lançado; dos 100,00 devolvidos na venda delas, 64,00 são das camisetas. Ficam fora 256,00 (PEND-330):
      // (34400 − 15000) ÷ 34400 = 56,40 %; com tudo dentro seria 75 %.
      await openReport(page, "indicadores", "Indicadores");
      const text = await plain(page.locator("main"));
      expect(text).toMatch(/56,40 ?%/u);
      expect(text).toMatch(/R\$ 256,00 vendidos \(42,67 ?% do faturamento líquido\) ficaram de fora/u);
      expect(text).toMatch(/R\$ 300,00/u);
      await shot(dono, info, "indicadores-liquido");
      // PMR só com dinheiro: a única baixa a receber do mês é o abatimento da devolução (100,00, 10 dias depois da venda), que não tem conta.
      const settled = await dbSelect<{ cents: string; days: string; cash: boolean }>(probe, company, `SELECT s.principal_cents::text AS cents, (s.paid_on - d.competence_date)::text AS days, s.bank_account_id IS NOT NULL AS cash
        FROM public.fin_settlements s JOIN public.fin_installments i ON i.id = s.installment_id JOIN public.fin_documents d ON d.id = i.document_id WHERE d.direction = 'receber' AND s.kind = 'baixa' AND s.paid_on BETWEEN $1 AND $2`, DEC);
      expect(settled).toEqual([{ cents: "10000", days: "10", cash: false }]);
      const answer = (await api<{ report: { totals: Record<string, number | null> } }>(page, "GET", "/api/reports/library/indicadores?preset=mes_atual")).data.report;
      expect(answer.totals).toHaveProperty("pmr_dias", null);
      expect(text).not.toMatch(/10 dias/u);
      record(info, "vendas-devolucoes", { sales, pos, notes, ledger, cost, tela: text.slice(0, 2_500) });
    });
    await closePeople([dono], info, company);
  });

  test("Saúde do cliente lê as conversas reais; sem ligação certa o fator fica sem dado e não tira ponto", async ({ browser, page: probe }, info) => {
    const company = await newCompany(probe, "f6-conversas", info);
    await seed(probe, company, "conversas");
    const dono = await openPerson(browser, info, company, "dono");
    await openRoute(dono.page, "/dashboard/saude-negocio");
    const main = dono.page.locator("main");
    // Maria: (65×30 + 50×30 + 55×20 + 96×20) ÷ 100 = 64,7 → 65. Gêmeos: tudo sem dado = 50 (pelo cadastro de 300 dias seria 40).
    // Quieto: sem conversa e com telefone próprio, vale o cadastro: (50×30 + 50×30 + 50×20 + 40×20) ÷ 100 = 48.
    for (const [name, score] of [["Maria", 65], ["Gêmeo um", 50], ["Gêmeo dois", 50], ["Quieto", 48]] as const) {
      await expect(main.getByRole("progressbar", { name: `Pontuação estimada de ${name} SINTETICO: ${score} de 100` })).toBeVisible();
    }
    const card = (name: string) => main.getByRole("listitem").filter({ has: dono.page.getByRole("progressbar", { name: new RegExp(`^Pontuação estimada de ${name} SINTETICO`, "u") }) });
    await expect(card("Maria")).toContainText("1 conversa fora do prazo");
    await expect(card("Gêmeo um")).toContainText("sem ligação certa");
    await shot(dono, info, "saude-conversas", true);
    await closePeople([dono], info, company);
  });
});

test.describe("em janeiro de 2027", () => {
  const NOW = "2027-01-05T15:00:00.000Z";
  test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, NOW); await page.close(); });

  test("devolver compra de 2027: a prévia avisa a sobra na conta e a nota que cobra mais", async ({ browser, page: probe }, info) => {
    const company = await newCompany(probe, "f6-devol27", info);
    const dono = await openPerson(browser, info, company, "dono", { now: NOW });
    const { page } = dono;
    await registerEstablishment(page, { name: "Matriz SINTETICO", cnpj: company.cnpj });
    await createLocation(page, { name: "Loja SINTETICO", code: "L1", defaultForSales: true });
    await createProduct(page, { name: "Parafuso inox SINTETICO", sku: "PARAF-F6", price: "10,00", ncm: "73181500", gtin: gtin13("789000000901") });
    await createSupplier(page, { name: "Fornecedor SINTETICO", cnpj: cnpjWithCheckDigits("447766550001") });
    const one = async (sql: string) => (await dbSelect<{ id: string }>(probe, company, sql))[0]!.id;
    const [supplier, location, item] = [await one("SELECT id::text AS id FROM public.parties WHERE name = 'Fornecedor SINTETICO'"), await one("SELECT id::text AS id FROM public.inventory_locations WHERE code = 'L1'"), await one("SELECT id::text AS id FROM public.catalog_items WHERE sku = 'PARAF-F6'")];
    const payables = () => dbSelect(probe, company, "SELECT origin, total_cents::int AS total FROM public.fin_documents ORDER BY origin, total_cents");
    /** Recebimento à mão de 200 × 5,00 = 1.000,00, conferido. */
    const conferred = async (label: string) => {
      const started = await api<{ receipt: { id: string; version: number } }>(page, "POST", "/api/purchases/receipts", { idempotencyKey: `f6-dev27-${label}-${company.companyId}`, purchaseOrderId: null, supplierPartyId: supplier, locationId: location });
      expect(started.status, JSON.stringify(started.error)).toBeLessThan(300);
      const { id, version } = started.data.receipt;
      const lines = await api(page, "PUT", `/api/purchases/receipts/${id}/lines`, { expectedVersion: version, lines: [{ orderLineId: null, productId: item, qtyMilli: 200_000, purchaseUnit: "UN", conversionFactor4: 10_000, unitPriceCents: 500, discountCents: 0, ipiCents: 0, icmsStCents: 0 }] });
      expect(lines.status, JSON.stringify(lines.error)).toBeLessThan(300);
      const preview = await api<{ previewHash: string; pendingDivergenceIds: string[] }>(page, "GET", `/api/purchases/receipts/${id}/preview`);
      expect(preview.status, JSON.stringify(preview.error)).toBe(200);
      return { id, previewHash: preview.data.previewHash, acceptedDivergenceIds: preview.data.pendingDivergenceIds };
    };
    const link = async (receiptId: string, receivedDocumentId: string, confirm?: { previewHash: string; acceptedDivergenceIds: string[] }) => {
      const done = await api(page, "POST", "/api/purchases/receipt-note-links", { receiptId, receivedDocumentId, idempotencyKey: `f6-dev27-liga-${receiptId}`, ...(confirm ? { confirm } : {}) });
      expect(done.status, JSON.stringify(done.error)).toBeLessThan(300);
    };
    const previewReturn = async (receiptId: string) => {
      await openRoute(page, "/dashboard/compras?aba=devolucoes");
      await page.getByRole("button", { name: "Nova devolução" }).click();
      const picker = page.getByRole("dialog", { name: "Nova devolução" });
      await picker.getByLabel("Recebimento").selectOption(receiptId);
      await picker.getByRole("button", { name: "Continuar" }).click();
      const panel = page.getByRole("dialog", { name: "Devolver mercadoria ao fornecedor" });
      await panel.getByLabel("Quantidade a devolver de Parafuso inox SINTETICO").fill("200");
      await panel.getByRole("button", { name: "Ver prévia da devolução" }).click();
      return { panel, warning: panel.getByRole("region", { name: "Prévia da devolução" }).getByRole("note", { name: "Conta do fornecedor" }) };
    };

    await test.step("a conta (1.050,00) difere do que a nota cobra (1.086,10): sobram 50,00 e a tela diz o que fazer", async () => {
      const { nota } = await seed<{ nota: string }>(probe, company, "nota2027", { conta: 105_000 });
      const { id, ...confirm } = await conferred("sobra");
      await link(id, nota, confirm);
      expect(await payables(), "uma conta só: a da nota").toEqual([{ origin: "nota_recebida", total: 105_000 }]);
      const { panel, warning } = await previewReturn(id);
      await expect(warning).toContainText(/A conta desta compra é de R\$\s1\.050,00 e a devolução de tudo volta R\$\s1\.000,00/u);
      await expect(warning).toContainText(/R\$\s50,00 continuam em aberto/u);
      await expect(warning).toContainText("Marcar como pago");
      await warning.scrollIntoViewIfNeeded();
      await shot(dono, info, "devolucao27-sobra", true);
      await panel.getByRole("button", { name: "Confirmar devolução" }).click();
      await page.getByRole("dialog", { name: "Confirmar a devolução" }).getByRole("button", { name: "Confirmar", exact: true }).click();
      await expect(panel.getByRole("region", { name: "Resultado da devolução" })).toContainText(/Abatido na conta a pagar\s*R\$\s1\.000,00/u);
      expect(await dbNumber(probe, company, "SELECT sum(amount_cents - paid_cents)::text AS n FROM public.fin_installments WHERE status IN ('aberta', 'parcial')"), "sobrou o que a prévia disse").toBe(5_000);
    });
    await test.step("recebimento confirmado e só depois ligado: a prévia diz que a nota cobra 86,10 a mais", async () => {
      const { id, ...confirm } = await conferred("depois");
      const confirmed = await api(page, "POST", `/api/purchases/receipts/${id}/confirm`, { ...confirm, idempotencyKey: `f6-dev27-conf-${id}` });
      expect(confirmed.status, JSON.stringify(confirmed.error)).toBe(200);
      const { nota } = await seed<{ nota: string }>(probe, company, "nota2027");
      await link(id, nota);
      const { warning } = await previewReturn(id);
      await expect(warning).toContainText(/A nota ligada cobra R\$\s1\.086,10, e a conta desta compra é de R\$\s1\.000,00/u);
      await expect(warning).toContainText(/R\$\s86,10 de diferença/u);
      await shot(dono, info, "devolucao27-nota-cobra-mais");
      record(info, "devolucao-2027", { contas: await payables(), aviso: await plain(warning) });
    });
    await closePeople([dono], info, company);
  });
});
