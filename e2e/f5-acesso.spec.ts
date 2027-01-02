import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F5_ENABLED,
  F5_SKIP_REASON,
  api,
  closeActors,
  dbSelect,
  expectCleanLogs,
  isoDay,
  newCompany,
  openActor,
  openRoute,
  saveEvidence,
  startTraces,
  type F5Company,
} from "./helpers/f5-aceite";
import { cnpjWithCheckDigits, createLocation, createProduct, createSupplier, manualEntry } from "./helpers/f5-cadastros";
import { POS_PATH, closeShift, createTerminal, openShift, payAndFinish, scan } from "./helpers/f5-caixa";
import { newServiceOrder, schedule } from "./helpers/f5-os";
import { createCompanyCustomer, createService } from "./helpers/f4-comercio";

/**
 * F5-J2 passo 6 — acesso (perfis prontos da F5-A1 + F5-J2-FIX), tudo local e de verdade. Primeiro 403 (antes de revelar existência);
 * registro alheio para quem vê "só os seus" = 404 igual ao inexistente.
 *   - técnico (Lucas) vê só as próprias OS e a própria agenda: a OS do Bruno não aparece e abre como "não encontrada" (404); a
 *     disponibilidade do Bruno → 403 ACCESS_OWN_ONLY;
 *   - comprador não aprova o próprio pedido (sem o botão; a rota → 403) nem devolve compra (sem o botão; a rota → 403);
 *   - operador vê só as próprias vendas (o turno da outra operadora → 404) e não reabre o turno (sem o botão; a rota → 403);
 *   - estoquista recebe a mercadoria do pedido e não aprova inventário (a rota → 403, mesmo para id inexistente);
 *   - nenhum dado de cartão nas respostas da API (gravadas durante o teste e no traço) nem nos logs da pilha.
 */
const P1 = { name: "Cabo de rede P1 SINTETICO", sku: "P1-CABO-J2", price: "10,00", ncm: "85444200" };
const SERVICE = { name: "Instalacao SINTETICO", sku: "SRV-INST-J2", price: "50,00", lc116: "01.07", nbs: "115013000" };
const SUPPLIER = { name: "Fornecedor Acesso J2 SINTETICO Ltda", cnpj: cnpjWithCheckDigits("223334440001") };
const NOBODY = "00000000-0000-4000-8000-00000000f5a2";

async function idOf(page: Page, company: F5Company, query: string, params: unknown[]): Promise<string> {
  const rows = await dbSelect<{ id: string }>(page, company, query, params);
  expect(rows, query).toHaveLength(1);
  return rows[0]!.id;
}

test.describe("F5-J2 acesso: técnico, comprador, operador e estoquista só no que podem; sem dado de cartão", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("cada perfil pronto da F5 vê e faz só o seu; 403 antes de revelar, 404 para o registro alheio", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "acesso", testInfo, ["comprador", "operador", "operador2", "tecnico", "tecnico2", "estoquista"]);
    const dono = await openActor(browser, testInfo, company, "dono");
    const comprador = await openActor(browser, testInfo, company, "comprador");
    const operador = await openActor(browser, testInfo, company, "operador");
    const operador2 = await openActor(browser, testInfo, company, "operador2");
    const tecnico = await openActor(browser, testInfo, company, "tecnico", { phone: true });
    const estoquista = await openActor(browser, testInfo, company, "estoquista");
    const actors = [dono, comprador, operador, operador2, tecnico, estoquista];
    await startTraces(actors, testInfo);
    const owner = dono.page;
    const lucas = company.users.tecnico!.name;
    const bruno = company.users.tecnico2!.name;

    await test.step("dona: depósito, produto com saldo, fornecedor, cliente, serviço, dois terminais e uma OS para cada técnico", async () => {
      await createLocation(owner, { name: "Depósito D1 SINTETICO", code: "D1", defaultForSales: true });
      await createProduct(owner, P1);
      await manualEntry(owner, { product: P1.name, location: "Depósito D1 SINTETICO", qty: "20", totalCost: "100,00", reason: "Saldo inicial SINTETICO" });
      await createSupplier(owner, SUPPLIER);
      await createCompanyCustomer(owner);
      await createService(owner, SERVICE);
      await createTerminal(owner, { name: "Caixa 1", code: "CX1" });
      await createTerminal(owner, { name: "Caixa 2", code: "CX2" });
      await newServiceOrder(owner, [{ kind: "Serviço", search: "Instalacao", option: /Instalacao SINTETICO/u }], "Instalar rede (SINTETICO) — Lucas");
      await (await schedule(owner, lucas, `${isoDay(1)}T09:00`)).getByRole("button", { name: "Fechar" }).first().click();
      await newServiceOrder(owner, [{ kind: "Serviço", search: "Instalacao", option: /Instalacao SINTETICO/u }], "Instalar rede (SINTETICO) — Bruno");
      await (await schedule(owner, bruno, `${isoDay(1)}T14:00`)).getByRole("button", { name: "Fechar" }).first().click();
    });

    await test.step("técnico: só as próprias OS e a própria agenda; a OS do Bruno = não encontrada (404); a agenda do Bruno = 403", async () => {
      const tech = tecnico.page;
      const mine = await idOf(owner, company, "SELECT id::text AS id FROM public.service_orders WHERE reported_issue LIKE '%Lucas'", []);
      const other = await idOf(owner, company, "SELECT id::text AS id FROM public.service_orders WHERE reported_issue LIKE '%Bruno'", []);
      const brunoId = await idOf(owner, company, "SELECT technician_member_id::text AS id FROM public.service_orders WHERE id = $1::uuid", [other]);
      const lucasId = await idOf(owner, company, "SELECT technician_member_id::text AS id FROM public.service_orders WHERE id = $1::uuid", [mine]);
      await openRoute(tech, "/dashboard/ordens-de-servico");
      await expect(tech.getByRole("link", { name: /^Abrir OS-\d+$/u })).toHaveCount(1);
      await openRoute(tech, `/dashboard/ordens-de-servico/${other}`);
      await expect(tech.getByRole("heading", { name: "Ordem de serviço não encontrada" })).toBeVisible();
      await expect(tech.locator("main")).toContainText("Ela não existe nesta empresa ou não é uma das suas.");
      const alien = await api(tech, "GET", `/api/service-orders/${other}`);
      const missing = await api(tech, "GET", `/api/service-orders/${NOBODY}`);
      expect([alien.status, alien.error?.code]).toEqual([404, "SERVICE_ORDER_NOT_FOUND"]);
      expect([missing.status, missing.error?.code], "alheia = inexistente").toEqual([alien.status, alien.error?.code]);
      expect((await api(tech, "GET", `/api/service-orders/${mine}`)).status).toBe(200);
      const from = `${isoDay(0)}T03:00:00.000Z`;
      const to = `${isoDay(3)}T03:00:00.000Z`;
      const agenda = await api<{ appointments: Array<{ serviceOrderId: string | null }> }>(tech, "GET", `/api/appointments?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
      expect(agenda.status).toBe(200);
      expect(agenda.data.appointments.map((appointment) => appointment.serviceOrderId)).toEqual([mine]);
      const foreign = await api(tech, "GET", `/api/appointments/availability?professionalMemberId=${brunoId}&date=${isoDay(1)}&durationMin=60`);
      expect([foreign.status, foreign.error?.code], "a agenda de outro profissional").toEqual([403, "ACCESS_OWN_ONLY"]);
      const own = await api(tech, "GET", `/api/appointments/availability?professionalMemberId=${lucasId}&date=${isoDay(1)}&durationMin=60`);
      expect(own.status, "a própria agenda").toBe(200);
    });

    let orderId = "";
    await test.step("comprador: cria e envia o pedido, não vê \"Aprovar pedido\" e a rota de aprovar → 403", async () => {
      const buyer = comprador.page;
      await openRoute(buyer, "/dashboard/compras");
      await buyer.getByRole("button", { name: "Novo pedido" }).first().click();
      const panel = buyer.getByRole("dialog", { name: "Novo pedido" });
      await panel.getByLabel("Fornecedor").selectOption({ label: SUPPLIER.name });
      await panel.getByLabel("Depósito que vai receber").selectOption({ label: "Depósito D1 SINTETICO" });
      await panel.getByLabel("Produto").first().selectOption({ label: P1.name });
      await panel.getByLabel("Quantidade").first().fill("10");
      await panel.getByLabel("Unidade de compra").first().fill("UN");
      await panel.getByLabel("Fator (CX com quantas unidades?)").first().fill("1");
      await panel.getByLabel("Preço unitário").first().fill("5,00");
      await panel.getByRole("button", { name: "Salvar rascunho" }).click();
      const detail = buyer.getByRole("dialog", { name: /^Pedido PC-\d+$/u });
      await detail.getByRole("button", { name: "Enviar para aprovação" }).click();
      await expect(buyer.getByText("Pedido enviado para aprovação.")).toBeVisible();
      await expect(detail.getByRole("button", { name: "Aprovar pedido" })).toHaveCount(0);
      orderId = await idOf(owner, company, "SELECT id::text AS id FROM public.purchase_orders", []);
      const approve = await api(buyer, "POST", `/api/purchases/orders/${orderId}/approve`, { previewHash: "0".repeat(64), idempotencyKey: "e2e-f5-acesso-aprovar-0001" });
      expect(approve.status).toBe(403);
      const ghost = await api(buyer, "POST", `/api/purchases/orders/${NOBODY}/approve`, { previewHash: "0".repeat(64), idempotencyKey: "e2e-f5-acesso-aprovar-0002" });
      expect(ghost.status, "403 antes de revelar se o pedido existe").toBe(403);
    });

    await test.step("dona aprova; estoquista recebe a mercadoria pelo pedido", async () => {
      await openRoute(owner, "/dashboard/compras");
      await owner.getByRole("button", { name: /^Abrir o pedido PC-\d+$/u }).first().click();
      const detail = owner.getByRole("dialog", { name: /^Pedido PC-\d+$/u });
      await detail.getByRole("button", { name: "Aprovar pedido" }).click();
      await owner.getByRole("dialog", { name: /^Aprovar o pedido PC-\d+$/u }).getByRole("button", { name: "Aprovar pedido" }).click();
      await expect(owner.getByText("Pedido aprovado.")).toBeVisible();
      const stocker = estoquista.page;
      await openRoute(stocker, "/dashboard/compras");
      await stocker.getByRole("button", { name: /^Abrir o pedido PC-\d+$/u }).first().click();
      await stocker.getByRole("dialog", { name: /^Pedido PC-\d+$/u }).getByRole("button", { name: "Receber mercadoria" }).click();
      const receipt = stocker.getByRole("dialog", { name: "Recebimento de mercadoria" });
      await receipt.getByLabel(`Quantidade recebida de ${P1.name}`).fill("10");
      await receipt.getByRole("button", { name: "Salvar conferência" }).click();
      await expect(stocker.getByText("Conferência salva.")).toBeVisible();
      await receipt.getByRole("button", { name: "Ver prévia da entrada" }).click();
      await receipt.getByRole("button", { name: "Confirmar entrada no estoque" }).click();
      await stocker.getByRole("dialog").filter({ has: stocker.getByRole("button", { name: "Confirmar", exact: true }) }).last().getByRole("button", { name: "Confirmar", exact: true }).click();
      await expect(stocker.getByText("Entrada confirmada no estoque.")).toBeVisible();
    });

    await test.step("comprador não devolve a compra (sem o botão; a rota → 403); estoquista não aprova inventário (→ 403)", async () => {
      const buyer = comprador.page;
      const receiptId = await idOf(owner, company, "SELECT id::text AS id FROM public.purchase_receipts WHERE confirmed_at IS NOT NULL", []);
      await openRoute(buyer, "/dashboard/compras?aba=recebimentos");
      await buyer.getByRole("button", { name: /^Abrir o recebimento/u }).first().click();
      await expect(buyer.getByRole("dialog", { name: "Recebimento de mercadoria" })).toContainText("Custo total da entrada");
      await expect(buyer.getByRole("button", { name: "Devolver mercadoria ao fornecedor" })).toHaveCount(0);
      const giveBack = await api(buyer, "POST", "/api/purchases/returns", { receiptId, idempotencyKey: "e2e-f5-acesso-devolver-0001", previewHash: "0".repeat(64), lines: [] });
      expect(giveBack.status).toBe(403);
      const countApproval = await api(estoquista.page, "POST", `/api/inventory/v2/counts/${NOBODY}/approve`, { idempotencyKey: "e2e-f5-acesso-inventario-0001", previewHash: "0".repeat(64) });
      expect(countApproval.status, "403 antes de revelar se o inventário existe").toBe(403);
    });

    await test.step("operadores: cada um vê só as próprias vendas; o turno da outra = 404; o operador não reabre (→ 403)", async () => {
      const first = operador.page;
      const second = operador2.page;
      await openShift(first, "50,00", "Caixa 1");
      await scan(first, P1.sku);
      await payAndFinish(first, "dinheiro", "10,00");
      await openShift(second, "50,00", "Caixa 2");
      await scan(second, P1.sku, 2);
      await payAndFinish(second, "dinheiro", "20,00");
      const shifts = await dbSelect<{ id: string; operator: string }>(owner, company, "SELECT id::text AS id, operator FROM public.pos_cash_registers ORDER BY opened_at, id");
      const mine = shifts.find((shift) => shift.operator === company.users.operador!.name)!.id;
      const hers = shifts.find((shift) => shift.operator === company.users.operador2!.name)!.id;
      await openRoute(first, `${POS_PATH}?aba=vendas`);
      await expect(first.locator("main")).toContainText("1 venda");
      const hersByMe = await api(first, "GET", `/api/pos/v2/shifts/${hers}`);
      const ghost = await api(first, "GET", `/api/pos/v2/shifts/${NOBODY}`);
      expect(hersByMe.status, "turno de outra operadora = inexistente").toBe(404);
      expect([hersByMe.status, hersByMe.error?.code]).toEqual([ghost.status, ghost.error?.code]);
      // F5-J2D (triagem T5): "só os seus" filtra a lista (200 vazia); 403/500 ou corpo de erro não passam mais, e o id da venda
      // da outra operadora não aparece em lugar nenhum do corpo.
      const herSaleIds = (await dbSelect<{ id: string }>(owner, company, "SELECT id::text AS id FROM public.pos_sales WHERE register_id = $1::uuid", [hers])).map((row) => row.id);
      expect(herSaleIds.length, "a outra operadora vendeu no turno dela").toBeGreaterThan(0);
      const herSales = await api<{ items?: unknown[] }>(first, "GET", `/api/pos/v2/sales?shiftId=${hers}&limit=50`);
      expect([herSales.status, herSales.data.items?.length], "não vê as vendas da outra operadora").toEqual([200, 0]);
      for (const saleId of herSaleIds) expect(JSON.stringify(herSales.data), "id da venda alheia").not.toContain(saleId);
      await openRoute(first, `${POS_PATH}?aba=venda`);
      await closeShift(first, { Dinheiro: "60,00" });
      await expect(first.getByRole("region", { name: "Último turno deste caixa" }).getByRole("button", { name: "Reabrir o turno" })).toHaveCount(0);
      const reopen = await api(first, "POST", `/api/pos/v2/shifts/${mine}/reopen`, { idempotencyKey: "e2e-f5-acesso-reabrir-0001", previewHash: "0".repeat(64), reason: "Tentativa sem permissão (SINTETICO)" });
      expect(reopen.status).toBe(403);
    });

    const logs = await expectCleanLogs(owner, company);
    const closed = await closeActors(actors, testInfo, company, "acesso");
    await saveEvidence(testInfo, "acesso", closed.files, { logs: { linhas: logs.secrets.linhas }, ...closed.summary });
  });
});
