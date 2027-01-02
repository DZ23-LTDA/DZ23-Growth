import { expect } from "@playwright/test";

import { test } from "./helpers/jornada";
import { registerEstablishment } from "./helpers/f4-fiscal-setup";
import { cnpjWithCheckDigits, createLocation, createProduct, createSupplier, gtin13 } from "./helpers/f5-cadastros";
import { F6_ENABLED, F6_SKIP_REASON, api, closePeople, dbSelect, grid, newCompany, openPerson, openReport, openRoute, plain, record, setServerClock, shot } from "./helpers/f6-aceite";

/** F6-J2, ponto 3 — recebimento feito à mão em 2027: com e sem o valor cobrado pelo fornecedor, e a lista "Sem nota". */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
const NOW = "2027-01-05T15:00:00.000Z";
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, NOW); await page.close(); });

const P = { name: "Parafuso inox SINTETICO", sku: "PARAF-F6", price: "10,00", ncm: "73181500", gtin: gtin13("789000000901") };
const SUPPLIER = { name: "Fornecedor SINTETICO", cnpj: cnpjWithCheckDigits("447766550001") };

test("ponto 3: valor cobrado vira a conta a pagar; sem ele a tela avisa e a lista 'Sem nota' mostra os dois", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-receb27", info);
  const dono = await openPerson(browser, info, company, "dono", { now: NOW });
  const { page } = dono;
  await registerEstablishment(page, { name: "Matriz SINTETICO", cnpj: company.cnpj });
  await createLocation(page, { name: "Loja SINTETICO", code: "L1", defaultForSales: true });
  await createProduct(page, P);
  await createSupplier(page, SUPPLIER);
  const one = async (sql: string) => (await dbSelect<{ id: string }>(probe, company, sql))[0]!.id;
  const [supplier, location, item] = [await one("SELECT id::text AS id FROM public.parties WHERE name = 'Fornecedor SINTETICO'"), await one("SELECT id::text AS id FROM public.inventory_locations WHERE code = 'L1'"), await one("SELECT id::text AS id FROM public.catalog_items WHERE sku = 'PARAF-F6'")];
  const payables = async () => (await dbSelect<{ total: string }>(probe, company, "SELECT total_cents::text AS total FROM public.fin_documents WHERE origin = 'compra' ORDER BY created_at, id")).map((row) => Number(row.total));

  // Duas entradas iguais de 200 × 5,00 = 1.000,00: uma com o cobrado (1.086,10, com os tributos de 2027 por fora), outra sem.
  for (const charged of ["1.086,10", null]) await test.step(charged ? "com o valor cobrado" : "sem o valor cobrado", async () => {
    const started = await api<{ receipt: { id: string; version: number } }>(page, "POST", "/api/purchases/receipts", { idempotencyKey: `f6-rec27-${charged ? "com" : "sem"}-${company.companyId}`, purchaseOrderId: null, supplierPartyId: supplier, locationId: location });
    expect(started.status, JSON.stringify(started.error)).toBeLessThan(300);
    const lines = await api(page, "PUT", `/api/purchases/receipts/${started.data.receipt.id}/lines`, { expectedVersion: started.data.receipt.version, lines: [{ orderLineId: null, productId: item, qtyMilli: 200_000, purchaseUnit: "UN", conversionFactor4: 10_000, unitPriceCents: 500, discountCents: 0, ipiCents: 0, icmsStCents: 0 }] });
    expect(lines.status, JSON.stringify(lines.error)).toBeLessThan(300);
    await openRoute(page, "/dashboard/compras?aba=recebimentos");
    await page.getByRole("button", { name: /^Abrir o recebimento de .*em conferência/u }).first().click();
    await page.getByRole("button", { name: "Ver prévia da entrada" }).click();
    await page.getByLabel("Aceitar esta divergência").check();
    await page.getByRole("button", { name: "Confirmar entrada no estoque" }).click();
    const dialog = page.getByRole("dialog", { name: "Confirmar a entrada no estoque" });
    const field = dialog.getByLabel("Valor cobrado pelo fornecedor (R$)");
    await expect(field).toBeVisible();
    if (charged) {
      await field.fill("abc");
      await dialog.getByRole("button", { name: "Confirmar", exact: true }).click();
      await expect(dialog.getByRole("alert")).toContainText("digite um valor em reais maior que zero");
      await field.fill(charged);
      await field.scrollIntoViewIfNeeded();
      await shot(dono, info, "receb27-valor-cobrado", true);
    }
    await dialog.getByRole("button", { name: "Confirmar", exact: true }).click();
    const done = page.getByRole("region", { name: "Resultado da entrada" });
    await expect(done).toContainText("Entrada confirmada");
    if (charged) await expect(done).not.toContainText("O valor cobrado não foi informado");
    else await expect(done).toContainText("O valor cobrado não foi informado");
    await shot(dono, info, charged ? "receb27-resultado-com" : "receb27-resultado-sem");
  });
  expect(await payables()).toEqual([108_610, 100_000]);

  await test.step("lista 'Sem nota'", async () => {
    await openRoute(page, "/dashboard/compras?aba=recebimentos");
    await page.getByRole("button", { name: "Sem nota", exact: true }).click();
    const { root, rows } = grid(page, "Recebimentos");
    await expect(rows).toHaveCount(2);
    await expect(root).toContainText("Não informado");
    await expect(root).toContainText(/R\$\s1\.086,10/u);
    await shot(dono, info, "receb27-sem-nota", true);
  });
  expect(await payables(), "abrir a lista não muda a conta").toEqual([108_610, 100_000]);
  await test.step("o relatório de compras de janeiro traz as duas entradas", async () => {
    // A conferência com o razão de estoque NÃO é olhada aqui: a baixa é datada pelo relógio do banco (o real) e a confirmação pelo da API
    // (2027), com semanas entre os dois; a leitura aceita 1 dia. Com datas coerentes ela está provada em f6-biblioteca-reconcilia.
    await openReport(page, "compras", "Compras");
    expect(await dbSelect(probe, company, "SELECT sum(rl.cost_cents)::text AS total FROM public.purchase_receipt_lines rl JOIN public.purchase_receipts r ON r.id = rl.receipt_id WHERE r.status = 'confirmado'")).toEqual([{ total: "200000" }]);
    await expect(page.getByTestId("relatorio-totais")).toContainText(/R\$\s2\.000,00/u);
    record(info, "recebimento-2027", { contas: await payables(), relatorio: await plain(page.getByTestId("relatorio-totais")) });
  });
  await closePeople([dono], info, company);
});
