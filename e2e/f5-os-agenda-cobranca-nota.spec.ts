import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  F5_ENABLED,
  F5_SKIP_REASON,
  asF4,
  brDate,
  closeActors,
  dbSelect,
  expectCleanLogs,
  formatCents,
  isoDay,
  newCompany,
  openActor,
  openRoute,
  saveEvidence,
  startTraces,
  type F5Company,
} from "./helpers/f5-aceite";
import { createLocation, createProduct, manualEntry } from "./helpers/f5-cadastros";
import { localInput, newServiceOrder, pick, schedule } from "./helpers/f5-os";
import { CUSTOMER_NAME, createCompanyCustomer, createService, saleDialog } from "./helpers/f4-comercio";
import { RULES_CENARIO_3, configureFiscal, connectSecrets } from "./helpers/f4-fiscal-setup";
import { SIMULATION_SEAL, confirmIssue, expectIssueRefused, previewDialog } from "./helpers/f4-notas";

/**
 * F5-J2 passo 4 — "OS → agenda → peças/mão de obra → cobrança → documento fiscal" (GOAL §11), tudo local e de verdade.
 *
 * A dona (no balcão: o perfil pronto "Atendente" da F5-A1 só VÊ as OS) abre a OS para o cliente PJ com 1 peça (P1) e 1 serviço e agenda
 * o técnico Lucas às 09:00 de amanhã; outro agendamento do Lucas às 09:30 (outra OS) é recusado com a mensagem do conflito. O técnico,
 * no celular (390 px), inicia a execução (a peça fica reservada), faz o checklist, tira 1 foto, aponta 95 min de mão de obra e colhe o
 * aceite: a alternativa por teclado ("Digitar nome como aceite") funciona e o cliente assina na tela. O aceite conclui a OS e consome a
 * peça pelo custo médio. A dona fatura → venda de origem OS + conta a receber; "Emitir nota" na venda → NF-e para a peça; a NFS-e da
 * prefeitura do serviço e da mão de obra não tem emissor (JUNCAO-R27-W1, medido no emissor de verdade): a tela diz para emitir no site da
 * prefeitura e nada sai; a OS mostra "Faturada" com o link da venda.
 *
 * Valores (centavos): P1 entra 10 un por 100 000 (médio R$ 100,00) → a peça consumida sai por 10 000 → 9 un / 90 000. OS: peça
 * 15 000 + serviço 8 000 + mão de obra 95 min × R$ 120,00/h = 19 000 → total 42 000 (conta a receber 42 000).
 */
const P1 = { name: "Placa de circuito P1 SINTETICO", sku: "P1-PLACA-J2", price: "150,00", ncm: "94036000" };
const SERVICE = { name: "Revisao tecnica SINTETICO", sku: "SRV-REV-J2", price: "80,00", lc116: "01.07", nbs: "115013000" };
const LABOR = { name: "Mao de obra tecnica SINTETICO", sku: "SRV-MO-J2", price: "120,00", lc116: "01.07", nbs: "115013000" };
const SERVICE_RULE = {
  rule: "Prestação de serviço",
  fields: { "Item da LC 116": "0107", "Código tributário do município": "0107", "Alíquota de ISS (%)": "5", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-SP 000000" },
};
/** PNG 1×1 SINTÉTICO (a "foto" do equipamento). */
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function stockOf(page: Page, company: F5Company, sku: string) {
  const rows = await dbSelect<{ qty: string; value: string }>(page, company,
    `SELECT stock.stock::text AS qty, stock.stock_value_cents::text AS value
       FROM public.inventory_item_stock AS stock JOIN public.catalog_items AS item ON item.id = stock.product_id
      WHERE lower(item.sku) = lower($1)`, [sku]);
  return rows[0] ?? null;
}

test.describe("F5-J2 OS → agenda → peças e mão de obra → faturamento → NF-e e o aviso da NFS-e", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("OS agendada sem conflito, executada pelo técnico no celular, aceite na tela, peça pelo custo médio, faturada e com as notas", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "os", testInfo, ["tecnico"]);
    const dono = await openActor(browser, testInfo, company, "dono");
    await configureFiscal(dono.page, asF4(company), { rules: [...RULES_CENARIO_3, SERVICE_RULE] });
    await connectSecrets(dono.page, asF4(company), { csc: false });
    const tecnico = await openActor(browser, testInfo, company, "tecnico", { phone: true });
    await startTraces([dono, tecnico], testInfo);
    const owner = dono.page;
    const tech = tecnico.page;
    const lucas = company.users.tecnico!.name;

    await test.step("dona: depósito, peça P1 com custo, serviço, mão de obra, cliente PJ e o modelo de checklist", async () => {
      await createLocation(owner, { name: "Depósito D1 SINTETICO", code: "D1", defaultForSales: true });
      await createProduct(owner, P1);
      await manualEntry(owner, { product: P1.name, location: "Depósito D1 SINTETICO", qty: "10", totalCost: "1.000,00", reason: "Saldo inicial SINTETICO" });
      await createService(owner, SERVICE);
      await createService(owner, LABOR);
      await createCompanyCustomer(owner);
      // JUNCAO-O11: o modelo de checklist pela tela (FIX-O11C, Ordens de serviço › Modelos de checklist), com um item obrigatório;
      // desativar e reativar pela mesma tela (nada é apagado).
      await openRoute(owner, "/dashboard/ordens-de-servico");
      await owner.getByRole("link", { name: "Modelos de checklist" }).or(owner.getByRole("button", { name: "Modelos de checklist" })).first().click();
      await expect(owner).toHaveURL(/\/dashboard\/ordens-de-servico\/modelos-de-checklist$/u);
      await owner.getByRole("button", { name: "Novo modelo" }).click();
      const form = owner.getByRole("form", { name: "Novo modelo de checklist" });
      await form.getByLabel("Nome do modelo").fill("Revisão de notebook SINTETICO");
      await form.getByLabel("Texto do item 1").fill("Equipamento liga");
      await form.getByLabel("Item 1 é obrigatório").check();
      await form.getByRole("button", { name: "Adicionar item" }).click();
      await form.getByLabel("Texto do item 2").fill("Limpeza feita");
      await form.getByRole("button", { name: "Salvar modelo" }).click();
      const saved = owner.getByRole("list", { name: "Modelos de checklist" }).getByRole("listitem", { name: "Revisão de notebook SINTETICO" });
      await expect(saved).toContainText("2 itens");
      await saved.getByRole("button", { name: "Desativar Revisão de notebook SINTETICO" }).click();
      await saved.getByRole("button", { name: "Reativar Revisão de notebook SINTETICO" }).click();
      await expect(saved.getByRole("button", { name: "Desativar Revisão de notebook SINTETICO" })).toBeVisible();
    });

    let orderNumber = "";
    let orderUrl = "";
    const nine = `${isoDay(1)}T09:00`;
    await test.step("dona abre a OS (1 peça + 1 serviço) e agenda o Lucas às 09:00; outro agendamento dele às 09:30 é recusado", async () => {
      orderNumber = await newServiceOrder(owner, [
        { kind: "Peça", search: "Placa", option: /Placa de circuito P1 SINTETICO/u },
        { kind: "Serviço", search: "Revisao", option: /Revisao tecnica SINTETICO/u },
      ], "Não liga (relato SINTETICO)");
      orderUrl = owner.url();
      const first = await schedule(owner, lucas, nine);
      await expect(first).toContainText(`OS agendada para ${brDate(isoDay(1))} 09:00.`);
      await first.getByRole("button", { name: "Fechar" }).first().click();
      await expect(owner.getByText("Agendada", { exact: true }).first()).toBeVisible();
      await newServiceOrder(owner, [{ kind: "Serviço", search: "Revisao", option: /Revisao tecnica SINTETICO/u }], "Outro equipamento (SINTETICO)");
      const second = await schedule(owner, lucas, `${isoDay(1)}T09:30`);
      await expect(second).toContainText(`Este profissional já tem um agendamento em ${brDate(isoDay(1))} das 09:00 às 10:00. Escolha um dos horários livres.`);
    });

    await test.step("técnico no celular: vê a OS dele, inicia a execução e a peça fica reservada", async () => {
      await openRoute(tech, "/dashboard/ordens-de-servico");
      await tech.getByRole("link", { name: `Abrir ${orderNumber}` }).first().click();
      await expect(tech.getByRole("heading", { level: 1, name: orderNumber })).toBeVisible();
      await tech.getByRole("button", { name: "Iniciar execução" }).click();
      await expect(tech.getByText("Em execução", { exact: true }).first()).toBeVisible();
      await expect(tech.getByRole("list", { name: "Peças reservadas" })).toContainText("Reservada para a execução");
    });

    await test.step("checklist, 1 foto e 95 min de mão de obra (lançamento manual)", async () => {
      await tech.getByLabel("Modelo de checklist").selectOption({ label: "Revisão de notebook SINTETICO" });
      for (const item of ["Equipamento liga", "Limpeza feita"]) await tech.getByRole("radiogroup", { name: item }).or(tech.getByRole("group", { name: item })).first().getByLabel("Sim").check();
      await tech.getByRole("button", { name: "Salvar checklist" }).click();
      await tech.getByLabel("Tirar ou escolher foto").setInputFiles({ name: "foto-equipamento-SINTETICO.png", mimeType: "image/png", buffer: PHOTO });
      await expect(tech.getByRole("button", { name: "Abrir foto 1" })).toBeVisible();
      await pick(tech.locator("main"), "Serviço de mão de obra", "Mao", "Serviços encontrados", /Mao de obra tecnica SINTETICO/u);
      await tech.getByRole("button", { name: "Lançar horas manualmente" }).click();
      const end = new Date(Date.now() - 2 * 60_000);
      const start = new Date(end.getTime() - 95 * 60_000);
      await tech.getByLabel("Início", { exact: true }).fill(localInput(start));
      await tech.getByLabel("Fim", { exact: true }).fill(localInput(end));
      await tech.getByRole("button", { name: "Lançar horas" }).click();
      await expect(tech.locator("main")).toContainText("95 min");
      await expect(tech.locator("main")).toContainText(formatCents(19_000));
    });

    await test.step("aceite: a alternativa por teclado funciona e o cliente assina na tela; a OS conclui e a peça sai pelo custo médio", async () => {
      await tech.getByRole("button", { name: "Aguardar aceite" }).click();
      await expect(tech.getByText("Aguardando aceite", { exact: true }).first()).toBeVisible();
      await tech.getByRole("button", { name: "Registrar aceite do cliente" }).click();
      const dialog = tech.getByRole("dialog", { name: "Aceite do cliente" });
      await dialog.getByLabel("Nome de quem aceita").fill("Cliente Responsavel SINTETICO");
      // Teclado: as setas trocam a forma de aceite (grupo de rádios) e o texto da alternativa aparece; de volta à assinatura na tela.
      await dialog.getByRole("radio", { name: "Assinar na tela" }).focus();
      await tech.keyboard.press("ArrowDown");
      await expect(dialog.getByRole("radio", { name: "Digitar nome como aceite" })).toBeChecked();
      await expect(dialog).toContainText("O aceite fica registrado como nome digitado, sem desenho da assinatura.");
      await expect(dialog.getByRole("button", { name: "Confirmar aceite" })).toBeEnabled();
      await tech.keyboard.press("ArrowUp");
      await expect(dialog.getByRole("radio", { name: "Assinar na tela" })).toBeChecked();
      const pad = dialog.getByRole("img", { name: "Área para assinar com o dedo ou o mouse" });
      const box = (await pad.boundingBox())!;
      await tech.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.6);
      await tech.mouse.down();
      for (const [x, y] of [[0.35, 0.3], [0.5, 0.7], [0.65, 0.3], [0.8, 0.6]] as const) await tech.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 6 });
      await tech.mouse.up();
      await dialog.getByRole("button", { name: "Confirmar aceite" }).click();
      await expect(dialog).toContainText("Aceite registrado em nome de Cliente Responsavel SINTETICO. A OS foi concluída.");
      expect(await stockOf(owner, company, P1.sku)).toEqual({ qty: "9.000", value: "90000" });
      const part = await dbSelect<{ qty: string; value: string }>(owner, company,
        `SELECT movement.quantity::text AS qty, movement.value_cents::text AS value FROM public.inventory_stock_movements AS movement
          JOIN public.catalog_items AS item ON item.id = movement.product_id WHERE lower(item.sku) = lower($1) AND movement.quantity < 0`, [P1.sku]);
      expect(part).toEqual([{ qty: "-1.000", value: "-10000" }]);
    });

    let saleUrl = "";
    let serviceNote = "";
    await test.step("dona fatura: venda de origem OS + conta a receber de R$ 420,00", async () => {
      await owner.goto(orderUrl);
      await owner.getByRole("button", { name: "Faturar" }).click();
      const dialog = owner.getByRole("dialog", { name: "Faturar a ordem de serviço" });
      await expect(dialog).toContainText(formatCents(42_000));
      // F5-J2-FIX: com a peça e as duas regras padrão de NF-e, a dona escolhe a natureza da nota de produto no faturamento.
      await dialog.getByLabel("Natureza da operação da peça").selectOption({ label: "Venda de mercadoria" });
      await dialog.getByRole("button", { name: "Atualizar a prévia" }).click();
      await dialog.getByRole("button", { name: "Confirmar faturamento" }).click();
      await expect(dialog).toContainText(/OS faturada\. A venda \d+ foi criada com a conta a receber/u);
      const link = dialog.getByRole("link", { name: /^Ver a venda \d+ e a nota$/u });
      saleUrl = (await link.getAttribute("href"))!;
      const receivable = await dbSelect<{ total: string; origin: string | null }>(owner, company,
        `SELECT sum(installment.amount_cents)::text AS total, sale.service_order_id::text AS origin
           FROM public.sales_documents AS sale
           JOIN public.sales_receivable_links AS link ON link.sale_id = sale.id
           JOIN public.fin_installments AS installment ON installment.id = link.fin_installment_id
          GROUP BY sale.id, sale.service_order_id`);
      expect(receivable).toEqual([{ total: "42000", origin: expect.any(String) }]);
    });

    await test.step("\"Emitir nota\" na venda: a NFS-e da prefeitura avisa o que fazer e não sai; a NF-e da peça sai; a OS mostra \"Faturada\" com o link", async () => {
      await owner.goto(saleUrl);
      const sale = owner.getByRole("dialog", { name: /^Venda nº \d+$/u });
      await expect(sale).toBeVisible();
      await sale.getByRole("button", { name: "Emitir nota dos serviços" }).click();
      const chooser = owner.getByRole("dialog").filter({ has: owner.getByRole("heading", { name: /^Emitir NFS-e/u }) });
      const model = chooser.getByLabel("Modelo da nota");
      // F5-J2D (triagem T9 b): a empresa do aceite tem mais de um modelo de serviço, então o seletor SEMPRE aparece (o traço da
      // rodada J2 mostra o selectOption); sem "if", a falta dele quebra o teste em vez de passar calada.
      await model.selectOption({ label: "NFS-e — serviços (prefeitura)" });
      const nfse = previewDialog(owner, "NFS-e");
      await expect(nfse).toContainText(SIMULATION_SEAL);
      await expect(nfse.getByRole("note").filter({ hasText: "A NFS-e municipal ainda não tem emissor" })).toContainText("emita no site da prefeitura");
      serviceNote = await expectIssueRefused(owner, null, nfse, /NFS-e municipal ainda não tem emissor/u);
      expect(serviceNote).toContain("emita no site da prefeitura");
      await owner.goto(saleUrl);
      await owner.getByRole("dialog", { name: /^Venda nº \d+$/u }).getByRole("button", { name: "Emitir nota dos produtos" }).click();
      const nfe = previewDialog(owner, "NF-e");
      await expect(nfe).toContainText(SIMULATION_SEAL);
      await confirmIssue(owner, nfe);
      await nfe.getByRole("button", { name: "Fechar" }).first().click();
      await owner.goto(orderUrl);
      await expect(owner.getByText("Faturada", { exact: true }).first()).toBeVisible();
      await expect(owner.getByRole("region", { name: "Faturamento" }).or(owner.locator("section").filter({ hasText: "Faturamento" })).first()
        .getByRole("link", { name: /^Ver a venda \d+ e a nota$/u })).toBeVisible();
      const notes = await dbSelect<{ type: string; status: string }>(owner, company, "SELECT type, canonical_status AS status FROM public.fiscal_documents ORDER BY type");
      // F5-J2D (triagem T9 a): o tipo E a situação gravada no banco. A NFS-e não saiu: nenhuma nota de serviço fica como autorizada.
      expect(notes).toEqual([{ type: "nfe", status: "autorizada" }]);
    });

    const logs = await expectCleanLogs(owner, company);
    const closed = await closeActors([dono, tecnico], testInfo, company, "os");
    await saveEvidence(testInfo, "os-agenda-cobranca-nota", closed.files, {
      os: orderNumber, totalCentavos: 42_000, maoDeObra: { minutos: 95, centavos: 19_000 }, notaDoServico: { modelo: "nfse", naoSaiu: serviceNote }, pecaConsumida: { qtyMilli: 1_000, centavos: 10_000 },
      estoqueP1: "9 un / 90 000", logs: { linhas: logs.secrets.linhas }, ...closed.summary,
    });
  });
});
