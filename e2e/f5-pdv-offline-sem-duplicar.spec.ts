import { expect, type Page, type Route } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F5_ENABLED,
  F5_SKIP_REASON,
  closeActors,
  dbSelect,
  expectCleanLogs,
  newCompany,
  openActor,
  openRoute,
  saveEvidence,
  startTraces,
  type F5Company,
} from "./helpers/f5-aceite";
import { createLocation, createProduct, manualEntry } from "./helpers/f5-cadastros";
import { POS_PATH, closeShift, createTerminal, openShift, payAndFinish, scan } from "./helpers/f5-caixa";

/**
 * F5-J2 passo 3 — "Sem duplicidade offline" (ADR-0008 §2.6–§2.10), tudo local e de verdade.
 *
 * A dona liga a venda sem internet (Configurações › Caixa). O operador abre o turno e, COM rede, envia a fila uma vez (o aparelho fica
 * registrado e recebe a confirmação do servidor). O navegador fica sem rede (`context.setOffline(true)`): 3 vendas (P1 em dinheiro,
 * P1 no Pix e P2 3 un acima do saldo de 2 un) vão para a fila deste aparelho ("Sem internet — 3 vendas na fila"); fechar o turno fica
 * bloqueado ("Exige internet."). A rede volta com o 1º envio SEGURADO depois de o servidor gravar: o selo mostra "3 vendas esperando
 * internet"; a página é recarregada no meio do envio; "Enviar agora" manda de novo — o servidor responde pela mesma chave
 * (`pos-v2:<aparelho>:<venda>`) e continuam 3 vendas: 2 aceitas e 1 "Pendência de estoque" (sem saldo negativo). A dona estorna a
 * pendência e o turno fecha sem divergência.
 *
 * Valores (centavos): P1 entra 10 un por 10 000 (R$ 10,00/un) e vende 2 → 8 un / 8 000; P2 entra 2 un por 1 000 e a venda de 3 un vira
 * pendência (nada baixa) e é estornada → 2 un / 1 000. Dinheiro esperado no fechamento: 10 000 + 2 000 (P1) + 1 500 (P2) − 1 500
 * (estorno devolve o dinheiro da gaveta) = 12 000; Pix 2 000.
 */
const P1 = { name: "Bolacha P1 SINTETICO", sku: "P1-BOL-J2", price: "20,00", ncm: "19053100" };
const P2 = { name: "Refrigerante P2 SINTETICO", sku: "P2-REF-J2", price: "5,00", ncm: "22021000" };

async function stockOf(page: Page, company: F5Company, sku: string) {
  const rows = await dbSelect<{ qty: string; value: string }>(page, company,
    `SELECT stock.stock::text AS qty, stock.stock_value_cents::text AS value
       FROM public.inventory_item_stock AS stock JOIN public.catalog_items AS item ON item.id = stock.product_id
      WHERE lower(item.sku) = lower($1)`, [sku]);
  return rows[0] ?? null;
}

test.describe("F5-J2 venda sem internet: fila, bloqueio do fechamento, reenvio sem duplicar e pendência de estoque", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("3 vendas offline sincronizam uma vez só (mesmo recarregando no meio do envio); a pendência é estornada e o turno fecha", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "offline", testInfo, ["operador"]);
    const dono = await openActor(browser, testInfo, company, "dono");
    const operador = await openActor(browser, testInfo, company, "operador");
    await startTraces([dono, operador], testInfo);
    const owner = dono.page;
    const cashier = operador.page;

    await test.step("dona: depósito, produtos com saldo e custo, terminal e a venda sem internet ligada", async () => {
      await createLocation(owner, { name: "Depósito D1 SINTETICO", code: "D1", defaultForSales: true });
      await createProduct(owner, P1);
      await createProduct(owner, P2);
      await manualEntry(owner, { product: P1.name, location: "Depósito D1 SINTETICO", qty: "10", totalCost: "100,00", reason: "Saldo inicial SINTETICO" });
      await manualEntry(owner, { product: P2.name, location: "Depósito D1 SINTETICO", qty: "2", totalCost: "10,00", reason: "Saldo inicial SINTETICO" });
      await createTerminal(owner, { name: "Caixa 1", code: "CX1" });
      await openRoute(owner, "/dashboard/configuracoes/caixa");
      await owner.getByRole("checkbox", { name: "Venda sem internet" }).check();
      await owner.getByRole("button", { name: "Salvar configurações" }).click();
      await expect(owner.getByText("Configurações do caixa salvas.")).toBeVisible();
    });

    await test.step("operador abre o turno e, com rede, envia a fila (registra o aparelho e guarda o catálogo)", async () => {
      await openShift(cashier, "100,00");
      // O catálogo vendável fica guardado no aparelho quando a aba Venda carrega os produtos.
      await expect(cashier.getByLabel("Código de barras ou SKU")).toBeVisible();
      await cashier.getByRole("tab", { name: "Pendências" }).click();
      await cashier.getByRole("button", { name: "Enviar agora" }).click();
      await expect(cashier.getByRole("status").filter({ hasText: /vendas? enviadas?\./u })).toBeVisible();
      await cashier.getByRole("tab", { name: "Venda", exact: true }).click();
      await expect(cashier.getByLabel("Código de barras ou SKU")).toBeVisible();
    });

    await test.step("sem rede: 3 vendas vão para a fila do aparelho; fechar o turno fica bloqueado com o motivo", async () => {
      await operador.context.setOffline(true);
      await expect(cashier.getByRole("status").filter({ hasText: /^Sem internet/u })).toBeVisible();
      await scan(cashier, P1.sku);
      await expect(await payAndFinish(cashier, "dinheiro", "20,00")).toContainText("Venda guardada na fila deste aparelho.");
      await scan(cashier, P1.sku);
      await expect(await payAndFinish(cashier, "pix", "20,00")).toContainText("Venda guardada na fila deste aparelho.");
      await scan(cashier, P2.sku, 3);
      await expect(await payAndFinish(cashier, "dinheiro", "15,00")).toContainText("Venda guardada na fila deste aparelho.");
      await expect(cashier.getByRole("status").filter({ hasText: "Sem internet — 3 vendas na fila" })).toBeVisible({ timeout: 30_000 });
      const close = cashier.getByRole("region", { name: "Turno do caixa" }).getByRole("button", { name: "Fechar", exact: true });
      await expect(close).toBeDisabled();
      await expect(close).toHaveAttribute("title", "Exige internet.");
      expect(await dbSelect(owner, company, "SELECT id FROM public.pos_offline_sales")).toHaveLength(0);
    });

    let held: Route | null = null;
    await test.step("a rede volta com o 1º envio segurado DEPOIS de o servidor gravar: \"3 vendas esperando internet\"; recarrega no meio do envio", async () => {
      await cashier.route("**/api/pos/v2/devices/*/sales", async (route) => {
        if (held === null) {
          held = route;
          await route.fetch(); // o servidor recebe e grava; a resposta nunca chega à tela (recarregar no meio)
          return;
        }
        await route.continue();
      });
      await operador.context.setOffline(false);
      await expect(cashier.getByRole("status").filter({ hasText: "3 vendas esperando internet" })).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => (await dbSelect(owner, company, "SELECT id FROM public.pos_offline_sales")).length, { timeout: 30_000 }).toBe(1);
      await cashier.reload();
      await cashier.unrouteAll({ behavior: "ignoreErrors" });
    });

    await test.step("\"Enviar agora\" depois de recarregar: continuam 3 vendas — 2 aceitas e 1 pendência de estoque, nenhuma em dobro", async () => {
      await openRoute(cashier, `${POS_PATH}?aba=pendencias`);
      await cashier.getByRole("button", { name: "Enviar agora" }).click();
      await expect(cashier.getByRole("status").filter({ hasText: /vendas? enviadas?\./u })).toBeVisible({ timeout: 60_000 });
      const queue = cashier.getByRole("list", { name: "Vendas na fila deste aparelho" }).getByRole("listitem");
      await expect(queue).toHaveCount(3);
      await expect(queue.filter({ hasText: "Aceita" })).toHaveCount(2);
      await expect(queue.filter({ hasText: "Pendência de estoque" })).toHaveCount(1);
      const offline = await dbSelect<{ state: string; count: string }>(owner, company, "SELECT state, count(*)::text AS count FROM public.pos_offline_sales GROUP BY state ORDER BY state");
      expect(offline).toEqual([{ state: "aceita", count: "2" }, { state: "pendencia_estoque", count: "1" }]);
      const sales = await dbSelect<{ count: string }>(owner, company, "SELECT count(*)::text AS count FROM public.pos_sales");
      expect(sales[0]!.count, "3 vendas no servidor, nenhuma em dobro").toBe("3");
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "8.000", value: "8000" });
      expect(await stockOf(owner, company, P2.sku), "sem saldo negativo: a venda acima do saldo não baixou nada").toEqual({ qty: "2.000", value: "1000" });
    });

    await test.step("a dona estorna a pendência; o turno fecha sem divergência", async () => {
      await openRoute(owner, `${POS_PATH}?aba=pendencias`);
      const remote = owner.getByRole("list", { name: "Vendas que chegaram da fila" }).getByRole("listitem").filter({ hasText: "Pendência de estoque" });
      await expect(remote).toContainText("Sem saldo no estoque para 1 produto: nada foi baixado.");
      await remote.getByRole("button", { name: "Estornar" }).click();
      const dialog = owner.getByRole("dialog", { name: "Estornar a venda" });
      await expect(dialog).toContainText("Devolver R$");
      await dialog.getByLabel("Motivo").fill("Venda sem saldo no estoque, estornada (SINTETICO)");
      await dialog.getByRole("button", { name: "Estornar a venda" }).click();
      await expect(dialog).toBeHidden();
      await expect(owner.getByRole("list", { name: "Vendas que chegaram da fila" })).toContainText("Venda estornada.");
      await openRoute(cashier, `${POS_PATH}?aba=venda`);
      const result = await closeShift(cashier, { Dinheiro: "120,00", Pix: "20,00" });
      expect(result).toMatch(/^Fechamento 1 gravado/u);
      // F5-J2D (triagem T9 c): sem divergência em qualquer caixa ("Divergência", "divergência", sem acento).
      expect(result).not.toMatch(/diverg[êe]ncia/iu);
      expect(await stockOf(owner, company, P2.sku)).toEqual({ qty: "2.000", value: "1000" });
    });

    const logs = await expectCleanLogs(owner, company);
    const closed = await closeActors([dono, operador], testInfo, company, "offline");
    await saveEvidence(testInfo, "pdv-offline-sem-duplicar", closed.files, {
      vendasNoServidor: 3, aceitas: 2, pendenciaEstoque: 1, estoqueFinal: { P1: "8 un / 8 000", P2: "2 un / 1 000" },
      fechamento: { dinheiro: 12_000, pix: 2_000 }, logs: { linhas: logs.secrets.linhas }, ...closed.summary,
    });
  });
});
