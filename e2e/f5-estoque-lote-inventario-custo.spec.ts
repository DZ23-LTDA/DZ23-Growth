import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F5_ENABLED,
  F5_SKIP_REASON,
  closeActors,
  dbSelect,
  expectCleanLogs,
  grid,
  isoDay,
  middayToday,
  newCompany,
  openActor,
  openRoute,
  operationsTick,
  runWorker,
  saveEvidence,
  startTraces,
  type F5Company,
} from "./helpers/f5-aceite";
import { createLocation, createProduct, manualEntry } from "./helpers/f5-cadastros";
import { CUSTOMER_NAME, createCompanyCustomer, createSale } from "./helpers/f4-comercio";

/**
 * F5-J2 passo 5 — estoque: lote e validade, FEFO, transferência, inventário cego, curva ABC e a rotina de conferência, tudo local e de
 * verdade.
 *
 * P1 controla lote e validade (a F5 não tem tela nem API para ligar isso no produto: a pilha liga no banco — lacuna no README). A dona
 * dá entrada de 2 lotes no D1: L-CEDO (vence em 5 dias) 10 un por R$ 50,00 e L-TARDE (vence em 60 dias) 10 un por R$ 70,00 → custo
 * médio da empresa R$ 6,00. A rotina `alertas-validade` (relógio fixo às 12:00) põe o L-CEDO no sino UMA vez (rodar de novo não
 * repete). A venda de 3 un tira do lote que vence primeiro (L-CEDO). Transferência de 5 un do L-TARDE de D1 para D2 sem mudar o custo
 * médio. O estoquista conta o D2 às cegas (3 un; diferença −2) e não aprova; a dona aprova e o ajuste sai pelo custo médio. A curva ABC
 * mostra P1 na classe A. A rotina `conferencia-estoque` roda sem divergência.
 *
 * Valores (centavos): entrada 5 000 + 7 000 = 12 000 em 20 un (médio 600); venda 3 un → −1 800 → 17 un / 10 200; transferência 5 un
 * (−3 000 em D1, +3 000 em D2: o valor da empresa não muda) → 17 / 10 200; ajuste −2 un pelo médio → −1 200 → 15 un / 9 000.
 */
const P1 = { name: "Leite integral P1 SINTETICO", sku: "P1-LEITE-J2", price: "10,00", ncm: "04012010" };
const P2 = { name: "Agua mineral P2 SINTETICO", sku: "P2-AGUA-J2", price: "3,00", ncm: "22011000" };

async function stockOf(page: Page, company: F5Company, sku: string) {
  const rows = await dbSelect<{ qty: string; value: string }>(page, company,
    `SELECT stock.stock::text AS qty, stock.stock_value_cents::text AS value
       FROM public.inventory_item_stock AS stock JOIN public.catalog_items AS item ON item.id = stock.product_id
      WHERE lower(item.sku) = lower($1)`, [sku]);
  return rows[0] ?? null;
}

async function lotBalances(page: Page, company: F5Company, sku: string) {
  return dbSelect<{ location: string; lot: string; qty: string }>(page, company,
    `SELECT location.code AS location, lot.code AS lot, balance.on_hand::text AS qty
       FROM public.inventory_location_balances AS balance
       JOIN public.inventory_locations AS location ON location.id = balance.location_id
       JOIN public.inventory_lots AS lot ON lot.id = balance.lot_id
       JOIN public.catalog_items AS item ON item.id = balance.product_id
      WHERE lower(item.sku) = lower($1) AND balance.on_hand <> 0
      ORDER BY location.code, lot.code`, [sku]);
}

test.describe("F5-J2 estoque: validade no sino, FEFO, transferência, inventário cego, ABC e conferência", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("lote que vence em 5 dias avisa uma vez, a venda tira do lote que vence primeiro e o inventário aprovado ajusta pelo custo médio", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "estoque", testInfo, ["estoquista"]);
    const dono = await openActor(browser, testInfo, company, "dono");
    const estoquista = await openActor(browser, testInfo, company, "estoquista");
    await startTraces([dono, estoquista], testInfo);
    const owner = dono.page;
    const stocker = estoquista.page;

    await test.step("dona: depósitos D1 e D2, P1 com lote e validade, 2 lotes com custo, P2 e o cliente", async () => {
      await createLocation(owner, { name: "Depósito D1 SINTETICO", code: "D1", defaultForSales: true });
      await createLocation(owner, { name: "Depósito D2 SINTETICO", code: "D2" });
      // JUNCAO-O11: lote e validade ligados pela tela do cadastro (FIX-O11B), não mais pelo atalho do banco.
      await createProduct(owner, { ...P1, lots: { expiry: true } });
      await createProduct(owner, P2);
      expect(await dbSelect<{ tracks_lots: boolean; tracks_expiry: boolean }>(owner, company,
        `SELECT tracks_lots, tracks_expiry FROM public.catalog_items WHERE lower(sku) = lower($1)`, [P1.sku])).toEqual([{ tracks_lots: true, tracks_expiry: true }]);
      const early = await manualEntry(owner, { product: P1.name, location: "Depósito D1 SINTETICO", qty: "10", totalCost: "50,00", reason: "Compra SINTETICA lote cedo", lot: { code: "L-CEDO", expiresOn: isoDay(5) } });
      expect(early.text).toContain("50,00");
      await manualEntry(owner, { product: P1.name, location: "Depósito D1 SINTETICO", qty: "10", totalCost: "70,00", reason: "Compra SINTETICA lote tarde", lot: { code: "L-TARDE", expiresOn: isoDay(60) } });
      await manualEntry(owner, { product: P2.name, location: "Depósito D1 SINTETICO", qty: "10", totalCost: "10,00", reason: "Saldo inicial SINTETICO" });
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "20.000", value: "12000" });
      await createCompanyCustomer(owner);
    });

    await test.step("o lote que vence em 5 dias aparece no sino UMA vez (a rotina rodada de novo não repete)", async () => {
      for (let round = 0; round < 2; round += 1) {
        const tick = operationsTick(await runWorker(owner, company, "worker:operacoes", "alertas-validade", middayToday()));
        expect(tick.failures, JSON.stringify(tick)).toBe(0);
      }
      const alerts = await dbSelect<{ lot: string }>(owner, company,
        "SELECT lot.code AS lot FROM public.inventory_lot_expiry_alerts AS alert JOIN public.inventory_lots AS lot ON lot.id = alert.lot_id");
      expect(alerts).toEqual([{ lot: "L-CEDO" }]);
      await openRoute(owner, "/dashboard");
      await owner.getByRole("button", { name: /^Notificações/u }).click();
      // O menu do sino (rótulo visível "Avisos").
      const menu = owner.getByRole("menu").filter({ hasText: "Avisos" });
      await expect(menu).toContainText("1 lote vencendo");
      expect((await menu.innerText()).match(/lotes? vencendo/gu), "um aviso só de lote vencendo").toHaveLength(1);
      await expect(menu).toContainText(`Lote L-CEDO de ${P1.name} vence em 5 dias`);
      await owner.keyboard.press("Escape");
    });

    await test.step("venda de 3 un tira do lote que vence primeiro (L-CEDO), pelo custo médio", async () => {
      await createSale(owner, { customer: CUSTOMER_NAME, items: [{ search: "Leite", name: /Leite integral P1 SINTETICO/u, quantity: "3", price: P1.price }], totalCents: 3_000 });
      expect(await lotBalances(owner, company, P1.sku)).toEqual([
        { location: "D1", lot: "L-CEDO", qty: "7.000" },
        { location: "D1", lot: "L-TARDE", qty: "10.000" },
      ]);
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "17.000", value: "10200" });
    });

    await test.step("transferência de 5 un do L-TARDE de D1 para D2 sem mudar o custo médio", async () => {
      await openRoute(owner, "/dashboard/estoque?aba=saldos");
      await owner.getByRole("button", { name: `Transferir ${P1.name} — D1 · lote L-TARDE` }).click();
      const dialog = owner.getByRole("dialog", { name: "Nova transferência" });
      await dialog.getByLabel("Depósito de destino").selectOption({ label: "Depósito D2 SINTETICO" });
      await dialog.getByLabel("Quantidade", { exact: true }).first().fill("5");
      await dialog.getByRole("button", { name: "Ver prévia" }).click();
      await expect(dialog.getByRole("list", { name: "Itens da transferência" })).toContainText("Entra em");
      await dialog.getByRole("button", { name: "Confirmar transferência" }).click();
      await expect(dialog).toContainText("Transferência concluída");
      await expect(dialog.getByTestId("valor-real")).toContainText("30,00");
      expect(await lotBalances(owner, company, P1.sku)).toEqual([
        { location: "D1", lot: "L-CEDO", qty: "7.000" },
        { location: "D1", lot: "L-TARDE", qty: "5.000" },
        { location: "D2", lot: "L-TARDE", qty: "5.000" },
      ]);
      expect(await stockOf(owner, company, P1.sku), "custo médio da empresa igual (R$ 6,00)").toEqual({ qty: "17.000", value: "10200" });
    });

    await test.step("inventário cego no D2: o estoquista conta 3 (diferença −2) e não aprova", async () => {
      await openRoute(stocker, "/dashboard/estoque?aba=inventario");
      await stocker.getByRole("button", { name: "Novo inventário" }).click();
      const create = stocker.getByRole("dialog", { name: "Novo inventário" });
      await create.getByLabel("Depósito", { exact: true }).selectOption({ label: "Depósito D2 SINTETICO" });
      await expect(create.getByLabel("Contagem cega")).toBeChecked();
      await create.getByRole("button", { name: "Abrir inventário" }).click();
      await expect(stocker.getByText("Inventário aberto. Pode começar a contar.")).toBeVisible();
      // A folha da contagem abre sozinha depois de abrir o inventário.
      const sheet = stocker.getByRole("dialog", { name: "Inventário" });
      await expect(sheet).toContainText("Depósito D2 SINTETICO");
      await expect(sheet.getByText("Esperado", { exact: false })).toHaveCount(0);
      await sheet.getByLabel(`Quantidade contada de ${P1.name}`).fill("3");
      await sheet.getByRole("button", { name: "Salvar contagem" }).click();
      await sheet.getByRole("button", { name: "Encerrar contagem" }).click();
      await expect(sheet).toContainText("Contagem encerrada. Aguardando quem aprova o inventário: a diferença só entra no estoque depois da aprovação.");
      await expect(stocker.getByRole("button", { name: "Aprovar ajuste" })).toHaveCount(0);
    });

    await test.step("a dona aprova: o ajuste de −2 un sai pelo custo médio (R$ 12,00)", async () => {
      await openRoute(owner, "/dashboard/estoque?aba=inventario");
      await owner.getByRole("button", { name: /^Abrir inventário de Depósito D2 SINTETICO/u }).first().click();
      const sheet = owner.getByRole("dialog", { name: "Inventário" });
      const difference = sheet.getByRole("list", { name: "Diferenças do inventário" }).getByRole("listitem", { name: P1.name });
      await expect(difference).toContainText("Esperado: 5 UN");
      await expect(difference).toContainText("Contado: 3 UN");
      await expect(difference).toContainText("Diferença: -2 UN (falta)");
      await expect(difference).toContainText("Valor estimado: R$ 12,00");
      await sheet.getByRole("button", { name: "Aprovar ajuste" }).click();
      const confirm = owner.getByRole("alertdialog", { name: "Aprovar o ajuste do inventário?" });
      await confirm.getByRole("button", { name: "Sim, aprovar" }).click();
      await expect(sheet).toContainText("O estoque foi ajustado ao que foi contado.");
      await expect(sheet).toContainText("Falta lançada: R$ 12,00");
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "15.000", value: "9000" });
    });

    await test.step("curva ABC: P1 na classe A", async () => {
      await openRoute(owner, "/dashboard/estoque?aba=indicadores");
      const abc = grid(owner, "Curva ABC");
      // Linha (desktop) ou cartão (390 px): classe "A" logo depois do nome (ou do rótulo "Classe"), com 100 % do valor consumido.
      const row = abc.rows.filter({ hasText: P1.name });
      await expect(row).toContainText(/(?:SINTETICO|Classe)\s*A\s*(?:Participação)?\s*100,0%/u);
      await expect(row).toContainText("R$ 18,00");
    });

    await test.step("a rotina conferencia-estoque roda sem divergência", async () => {
      const tick = operationsTick(await runWorker(owner, company, "worker:operacoes", "conferencia-estoque"));
      expect(tick.failures, JSON.stringify(tick)).toBe(0);
      expect(JSON.stringify(tick.errors ?? [])).not.toContain("INVENTORY_RECONCILIATION_DIVERGENT");
    });

    const logs = await expectCleanLogs(owner, company);
    const closed = await closeActors([dono, estoquista], testInfo, company, "estoque");
    await saveEvidence(testInfo, "estoque-lote-inventario-custo", closed.files, {
      entradas: { "L-CEDO": 5_000, "L-TARDE": 7_000, medio: 600 }, venda: { qtyMilli: 3_000, valor: 1_800, lote: "L-CEDO" },
      transferencia: { qtyMilli: 5_000, valor: 3_000 }, ajuste: { qtyMilli: -2_000, valor: -1_200 }, final: "15 un / 9 000",
      logs: { linhas: logs.secrets.linhas }, ...closed.summary,
    });
  });
});
