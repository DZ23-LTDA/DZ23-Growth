import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F5_ENABLED,
  F5_SKIP_REASON,
  api,
  asF4,
  brl,
  closeActors,
  control,
  dbSelect,
  expectCleanLogs,
  formatCents,
  grid,
  newCompany,
  openActor,
  openRoute,
  runWorker,
  saveEvidence,
  startTraces,
  switchUserOnDevice,
  type F5Company,
} from "./helpers/f5-aceite";
import { createLocation, createProduct, gtin13, manualEntry } from "./helpers/f5-cadastros";
import { POS_PATH, cartTotal, closeShift, createTerminal, openPayment, openShift, payAndFinish, scan } from "./helpers/f5-caixa";
import { CUSTOMER_NAME, createCompanyCustomer, createSale, saleDialog } from "./helpers/f4-comercio";
import { configureFiscal, connectSecrets } from "./helpers/f4-fiscal-setup";
import { SIMULATION_SEAL, confirmIssue, previewDialog } from "./helpers/f4-notas";

/**
 * F5-J2 passo 2 — "Venda/PDV → baixa de estoque → financeiro → fiscal" e E2E-03 (estoque), tudo local e de verdade; TEF só pelo
 * simulador (a prova real de TEF e adquirente é BLOCKED_BY_EXTERNAL_DEPENDENCY, PEND-82/83).
 *
 * A dona configura o fiscal (NFC-e com CSC SINTÉTICO), o depósito D1, os produtos com custo (entrada manual), o terminal "Caixa 1" e
 * o cliente PJ. O operador (perfil pronto "Operador de caixa") abre o turno com R$ 100,00, vende P1 2 un pelo LEITOR (GTIN) no Pix e
 * P2 1 un em dinheiro com troco; a dona emite a NFC-e da 1ª venda ("Autorizada", selo "Simulação"). Cartão pelo TEF simulado: P2
 * aprovada; P3 de R$ 10,03 (final 03) fica "Situação incerta — consultando" e não deixa cobrar de novo até a rotina `reconsulta-tef`
 * resolver. O vendedor confirma em Vendas uma venda de P1 1 un (conta a receber + baixa) e a cancela (estorno pelo valor exato).
 * F5-J2E (R-F5-20): o vendedor vê a quantidade do estoque e o catálogo, mas o servidor não lhe devolve custo (a dona recebe).
 * O operador fecha com o dinheiro R$ 1,00 a menos → justificativa → "Fechado com divergência"; só a dona reabre (no mesmo aparelho)
 * e fecha de novo; o histórico mostra os dois fechamentos.
 *
 * Valores fechados (centavos; custo médio = valor total ÷ quantidade, saída por `outflowValue`, estorno pelo valor exato):
 *   P1 entra 10 un por 100 000 (médio R$ 100,00): PDV −2 un = 20 000 → 8 un / 80 000; Vendas −1 un = 10 000 → 7 / 70 000; cancelamento
 *   +10 000 → 8 / 80 000. P2 entra 24 un por 12 000 (médio R$ 5,00): PDV dinheiro −1 = 500 → 23 / 11 500; PDV cartão −1 = 500 → 22 /
 *   11 000. P3 entra 2 un por 1 000: PDV cartão (incerta → aprovada) −1 = 500 → 1 / 500.
 *   Turno: dinheiro esperado 10 000 + 1 000 − 200 (troco) = 10 800; contado 10 700 → diferença −100.
 */
const P1 = { name: "Caneta azul P1 SINTETICO", sku: "P1-CAN-J2", price: "150,00", ncm: "96081000", gtin: gtin13("789000000201") };
const P2 = { name: "Copo descartavel P2 SINTETICO", sku: "P2-COPO-J2", price: "8,00", ncm: "39241000" };
const P3 = { name: "Item cartao P3 SINTETICO", sku: "P3-TEF-J2", price: "10,03", ncm: "39241000" };

async function stockOf(page: Page, company: F5Company, sku: string) {
  const rows = await dbSelect<{ qty: string; value: string }>(page, company,
    `SELECT stock.stock::text AS qty, stock.stock_value_cents::text AS value
       FROM public.inventory_item_stock AS stock JOIN public.catalog_items AS item ON item.id = stock.product_id
      WHERE lower(item.sku) = lower($1)`, [sku]);
  return rows[0] ?? null;
}

async function movementsOf(page: Page, company: F5Company, sku: string) {
  return dbSelect<{ kind: string; origin: string | null; qty: string; value: string | null }>(page, company,
    `SELECT movement.movement_type AS kind, movement.origin_kind AS origin, movement.quantity::text AS qty, movement.value_cents::text AS value
       FROM public.inventory_stock_movements AS movement JOIN public.catalog_items AS item ON item.id = movement.product_id
      WHERE lower(item.sku) = lower($1) ORDER BY movement.created_at, movement.id`, [sku]);
}

test.describe("F5-J2 venda no caixa → estoque → financeiro → NFC-e; venda em Vendas (E2E-03); TEF simulado; fechamento com divergência", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("operador vende pelo leitor, NFC-e autorizada, custo médio no razão, cartão incerto sem cobrar de novo, turno divergente reaberto só pela dona", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "pdv", testInfo, ["operador", "vendedor"]);
    const dono = await openActor(browser, testInfo, company, "dono");
    // Segredos (chave do emissor, certificado e senha, CSC) entram antes do traço.
    await configureFiscal(dono.page, asF4(company));
    await connectSecrets(dono.page, asF4(company));
    const operador = await openActor(browser, testInfo, company, "operador");
    const vendedor = await openActor(browser, testInfo, company, "vendedor");
    await startTraces([dono, operador, vendedor], testInfo);
    const owner = dono.page;
    const cashier = operador.page;
    const seller = vendedor.page;
    const traces: string[] = [];

    await test.step("dona: depósito D1, produtos com custo (entrada manual), cliente PJ e o terminal Caixa 1", async () => {
      await createLocation(owner, { name: "Depósito D1 SINTETICO", code: "D1", defaultForSales: true });
      for (const product of [P1, P2, P3]) await createProduct(owner, product);
      const p1 = await manualEntry(owner, { product: P1.name, location: "Depósito D1 SINTETICO", qty: "10", totalCost: "1.000,00", reason: "Saldo inicial SINTETICO" });
      expect(p1.text).toContain(brl(100_000));
      await manualEntry(owner, { product: P2.name, location: "Depósito D1 SINTETICO", qty: "24", totalCost: "120,00", reason: "Saldo inicial SINTETICO" });
      await manualEntry(owner, { product: P3.name, location: "Depósito D1 SINTETICO", qty: "2", totalCost: "10,00", reason: "Saldo inicial SINTETICO" });
      await createCompanyCustomer(owner);
      await createTerminal(owner, { name: "Caixa 1", code: "CX1" });
    });

    await test.step("operador abre o turno no Caixa 1 com R$ 100,00", async () => {
      const bar = await openShift(cashier, "100,00");
      await expect(bar).toContainText("Dinheiro inicial: R$ 100,00");
    });

    await test.step("venda 1: P1 2 un pelo leitor (GTIN) + Pix; venda 2: P2 1 un em dinheiro com troco", async () => {
      await scan(cashier, P1.gtin, 2);
      expect(await cartTotal(cashier)).toBe(brl(30_000));
      const first = await payAndFinish(cashier, "pix", "300,00");
      await expect(first).toContainText(`Venda concluída: ${formatCents(30_000)}`);
      await scan(cashier, P2.sku);
      expect(await cartTotal(cashier)).toBe(brl(800));
      const second = await payAndFinish(cashier, "dinheiro", "10,00");
      await expect(second).toContainText(`Venda concluída: ${formatCents(800)}`);
      await expect(second).toContainText(`Troco: ${formatCents(200)}`);
    });

    await test.step("dona emite a NFC-e da venda 1 (Vendas do turno): \"Autorizada\" com o selo \"Simulação\"", async () => {
      await openRoute(owner, `${POS_PATH}?aba=vendas`);
      const sales = owner.getByRole("list", { name: /Vendas do turno/u }).or(owner.getByRole("table", { name: /Vendas do turno/u })).first();
      const row = sales.locator("li, tr").filter({ hasText: formatCents(30_000) }).first();
      await row.getByRole("button", { name: "Nota fiscal" }).click();
      await owner.getByRole("button", { name: "Emitir NFC-e" }).first().click();
      const preview = previewDialog(owner, "NFC-e");
      await expect(preview).toContainText(SIMULATION_SEAL);
      await confirmIssue(owner, preview);
      await expect(preview.getByRole("status", { name: "Situação da nota" })).toContainText(SIMULATION_SEAL);
      await preview.getByRole("button", { name: "Fechar" }).first().click();
    });

    await test.step("estoque baixou pelo custo médio; kardex com a origem \"Venda no caixa\"; o espelho em Vendas não baixou de novo", async () => {
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "8.000", value: "80000" });
      expect(await stockOf(owner, company, P2.sku)).toEqual({ qty: "23.000", value: "11500" });
      const p1Moves = await movementsOf(owner, company, P1.sku);
      // Saída assinada no razão: −2 un por −20 000 (o custo médio de R$ 100,00), origem "pdv_venda"; nenhuma outra saída de P1.
      expect(p1Moves.filter((move) => move.kind !== "entry"), "uma saída só (a do caixa)").toEqual([
        { kind: "pos_sale", origin: "pdv_venda", qty: "-2.000", value: "-20000" },
      ]);
      await openRoute(owner, "/dashboard/estoque?aba=movimentos");
      const kardex = grid(owner, "Movimentos");
      await expect(kardex.rows.filter({ hasText: P1.name }).filter({ hasText: "Venda no caixa" })).toHaveCount(1);
      await expect(kardex.rows.filter({ hasText: P2.name }).filter({ hasText: "Venda no caixa" })).toHaveCount(1);
    });

    await test.step("o financeiro tem os lançamentos do caixa (Pix e dinheiro)", async () => {
      const ledger = await dbSelect<{ total: string; count: string }>(owner, company,
        "SELECT coalesce(sum(amount_cents), 0)::text AS total, count(*)::text AS count FROM public.pos_finance_ledger_entries");
      expect(Number(ledger[0]!.count)).toBeGreaterThan(0);
      expect(ledger[0]!.total).toBe(String(30_000 + 800));
    });

    await test.step("cartão pelo TEF simulado: P2 aprovada", async () => {
      await scan(cashier, P2.sku);
      const dialog = await openPayment(cashier);
      await dialog.getByLabel("Forma 1", { exact: true }).selectOption("debito");
      await dialog.getByLabel("Valor da forma 1").fill("8,00");
      await dialog.getByRole("button", { name: "Cobrar no cartão a forma 1" }).click();
      await expect(dialog).toContainText(/Aprovada — NSU \d{9}/u);
      await dialog.getByRole("button", { name: "Finalizar venda" }).click();
      await expect(cashier.getByRole("status", { name: "Venda concluída" })).toContainText(`Venda concluída: ${formatCents(800)}`);
    });

    await test.step("cartão de R$ 10,03 (final 03): \"Situação incerta — consultando\", não cobra de novo até a rotina resolver", async () => {
      // A maquininha simulada é uma só para a execução inteira: conta só as cobranças de R$ 10,03 que chegarem a partir daqui.
      const chargesOf1003 = async () => (await control<{ requests: Array<{ method: string; body: { amountCents?: number } | null }> }>(owner, "/tef/pedidos", {}))
        .requests.filter((request) => request.method === "POST" && request.body?.amountCents === 1003).length;
      const before = await chargesOf1003();
      await scan(cashier, P3.sku);
      const dialog = await openPayment(cashier);
      await dialog.getByLabel("Forma 1", { exact: true }).selectOption("debito");
      await dialog.getByLabel("Valor da forma 1").fill("10,03");
      await dialog.getByRole("button", { name: "Cobrar no cartão a forma 1" }).click();
      await expect(dialog).toContainText("Situação incerta — consultando, não cobre de novo", { timeout: 60_000 });
      await expect(dialog.getByRole("button", { name: "Cobrar no cartão a forma 1" })).toBeDisabled();
      await expect(dialog.getByRole("button", { name: "Finalizar venda" })).toBeDisabled();
      // A rotina do worker de operações (relógio 3 minutos à frente: a 1ª reconsulta vence 1 minuto depois da incerteza) resolve.
      const pending = await dbSelect<{ status: string }>(owner, company, "SELECT status FROM public.pos_card_transactions WHERE amount_cents = 1003");
      expect(pending.map((row) => row.status)).toEqual(["incerta"]);
      await runWorker(owner, company, "worker:operacoes", "reconsulta-tef", new Date(Date.now() + 3 * 60_000).toISOString());
      const resolved = await dbSelect<{ status: string; resolved: boolean }>(owner, company,
        "SELECT status, resolved_at IS NOT NULL AS resolved FROM public.pos_card_transactions WHERE amount_cents = 1003");
      expect(resolved).toEqual([{ status: "aprovada", resolved: true }]);
      expect(await chargesOf1003() - before, "uma cobrança só de R$ 10,03 (a rotina consulta, não cobra de novo)").toBe(1);
      await dialog.getByRole("button", { name: "Consultar a maquininha" }).click();
      await expect(dialog).toContainText(/Aprovada — NSU \d{9}/u);
      await dialog.getByRole("button", { name: "Finalizar venda" }).click();
      await expect(cashier.getByRole("status", { name: "Venda concluída" })).toContainText(`Venda concluída: ${formatCents(1003)}`);
      expect(await stockOf(owner, company, P3.sku)).toEqual({ qty: "1.000", value: "500" });
      expect(await stockOf(owner, company, P2.sku)).toEqual({ qty: "22.000", value: "11000" });
    });

    let saleNumber = "";
    await test.step("E2E-03: vendedor confirma em Vendas P1 1 un → conta a receber + baixa do estoque", async () => {
      saleNumber = await createSale(seller, {
        customer: CUSTOMER_NAME,
        items: [{ search: "Caneta", name: /Caneta azul P1 SINTETICO/u, quantity: "1", price: P1.price }],
        totalCents: 15_000,
      });
      await expect(saleDialog(seller, saleNumber).getByRole("list", { name: "Parcelas" })).toContainText(formatCents(15_000));
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "7.000", value: "70000" });
      const receivable = await dbSelect<{ total: string }>(owner, company,
        "SELECT total_cents::text AS total FROM public.fin_documents WHERE origin = 'sales' OR origin_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1");
      expect(receivable[0]?.total).toBe("15000");
    });

    await test.step("R-F5-20: o vendedor (contas a receber só as suas) não recebe custo do estoque nem do catálogo; a dona recebe", async () => {
      type Balances = { costVisible: boolean; items: Array<Record<string, unknown>> };
      const sellerBalances = await api<Balances>(seller, "GET", "/api/inventory/v2/balances");
      expect(sellerBalances.status).toBe(200);
      expect(sellerBalances.data.costVisible).toBe(false);
      expect(sellerBalances.data.items.length, "o vendedor vê a quantidade").toBeGreaterThan(0);
      for (const item of sellerBalances.data.items) {
        expect(item).not.toHaveProperty("stockValueCents");
        expect(item).not.toHaveProperty("averageUnitCost");
      }
      const sellerKardex = await api<Balances>(seller, "GET", "/api/inventory/v2/movements");
      expect(sellerKardex.status).toBe(200);
      expect(sellerKardex.data.costVisible).toBe(false);
      expect(sellerKardex.data.items.length).toBeGreaterThan(0);
      for (const item of sellerKardex.data.items) expect(item).not.toHaveProperty("valueCents");
      const sellerCatalog = await api<{ items: Array<Record<string, unknown>> }>(seller, "GET", "/api/catalog/items");
      expect(sellerCatalog.status).toBe(200);
      expect(sellerCatalog.data.items.length).toBeGreaterThan(0);
      for (const item of sellerCatalog.data.items) expect(item).not.toHaveProperty("costPriceCents");
      const ownerBalances = await api<Balances>(owner, "GET", "/api/inventory/v2/balances");
      expect(ownerBalances.data.costVisible).toBe(true);
      expect(ownerBalances.data.items.map((item) => item.stockValueCents), "a dona vê o valor do P1 (7 un / R$ 700,00)").toContain(70_000);
    });

    await test.step("cancelar a venda estorna pelo valor exato da saída", async () => {
      const dialog = saleDialog(seller, saleNumber);
      await dialog.getByRole("button", { name: "Cancelar venda" }).click();
      const confirm = seller.getByRole("alertdialog", { name: `Cancelar a venda nº ${saleNumber}?` });
      await confirm.getByLabel("Motivo do cancelamento").fill("Cliente desistiu (SINTETICO)");
      await confirm.getByRole("button", { name: "Cancelar venda" }).click();
      await expect(confirm).toBeHidden();
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "8.000", value: "80000" });
      const moves = await movementsOf(owner, company, P1.sku);
      // A venda de Vendas sai por −10 000 (custo médio) e o cancelamento devolve exatamente +10 000.
      const sale = moves.filter((move) => move.kind !== "entry" && move.kind !== "pos_sale");
      expect(sale.map((move) => [move.qty, move.value])).toEqual([["-1.000", "-10000"], ["1.000", "10000"]]);
    });

    await test.step("fechar o turno com R$ 1,00 a menos: exige justificativa → \"Fechado com divergência\"", async () => {
      const result = await closeShift(cashier, { Dinheiro: "107,00", Pix: "300,00", "Débito": "18,03" }, { Dinheiro: "Faltou R$ 1,00 na contagem (SINTETICO)" });
      expect(result).toContain("Fechamento 1 gravado com divergência");
      const card = cashier.getByRole("region", { name: "Último turno deste caixa" });
      await expect(card).toContainText("Fechado com divergência");
      await expect(card.getByRole("button", { name: "Reabrir o turno" }), "o operador não reabre").toHaveCount(0);
    });

    await test.step("só a dona reabre (no aparelho do caixa) e fecha de novo; o histórico mostra os dois fechamentos", async () => {
      traces.push(await switchUserOnDevice(operador, company, "dono", testInfo, "pdv"));
      await openRoute(cashier, `${POS_PATH}?aba=venda`);
      const card = cashier.getByRole("region", { name: "Último turno deste caixa" });
      await card.getByRole("button", { name: "Reabrir o turno" }).click();
      const reopen = cashier.getByRole("dialog", { name: "Reabrir o turno" });
      await reopen.getByLabel("Motivo").fill("Recontagem do dinheiro com a dona (SINTETICO)");
      await reopen.getByRole("button", { name: "Reabrir o turno" }).click();
      await expect(reopen).toBeHidden();
      const result = await closeShift(cashier, { Dinheiro: "108,00", Pix: "300,00", "Débito": "18,03" });
      expect(result).toContain("Fechamento 2 gravado");
      await openRoute(cashier, `${POS_PATH}?aba=turno`);
      await expect(cashier.getByRole("region", { name: "Fechamento 1 (deixou de valer)" })).toBeVisible();
      await expect(cashier.getByRole("region", { name: "Fechamento 2 (vigente)" })).toBeVisible();
      const events = await dbSelect<{ event_type: string }>(owner, company, "SELECT event_type FROM public.pos_shift_events ORDER BY created_at, id");
      expect(events.map((event) => event.event_type)).toEqual(["aberto", "fechamento", "reabertura", "fechamento"]);
    });

    const logs = await expectCleanLogs(owner, company);
    const closed = await closeActors([dono, operador, vendedor], testInfo, company, "pdv");
    await saveEvidence(testInfo, "venda-pdv-estoque-financeiro-fiscal", [...traces, ...closed.files], {
      estoqueFinal: { P1: "8 un / 80 000", P2: "22 un / 11 000", P3: "1 un / 500" }, turno: { esperadoDinheiro: 10_800, contadoPrimeiro: 10_700, diferenca: -100 },
      tef: { aprovada: 800, incertaResolvidaPelaRotina: 1003 }, vendaVendas: saleNumber, logs: { linhas: logs.secrets.linhas }, ...closed.summary,
    });
  });
});
