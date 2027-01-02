import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  formatCents,
  login,
  openRoute,
  runFiscalWorker,
  saveEvidence,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
} from "./helpers/f4-aceite";
import { CADEIRA, CUSTOMER_NAME, createCompanyCustomer, createProduct, createSale, saleDialog, stockProducts } from "./helpers/f4-comercio";
import { configureFiscal, connectSecrets, expectSetupReady } from "./helpers/f4-fiscal-setup";
import { POS_PATH, createTerminal, openShift, payAndFinish, scan } from "./helpers/f5-caixa";
import {
  SIMULATION_SEAL,
  accountingEvents,
  cancelNote,
  confirmIssue,
  downloadNoteFile,
  noteField,
  openNote,
  previewDialog,
  receiveSaleInstallment,
  recordedFileSha,
  runSettlementCheckUntil,
  waitNoteStatus,
} from "./helpers/f4-notas";

/**
 * F4-J2 passo 1 — "Venda → emissão → XML/PDF → cancelamento → reconciliação" (E2E-05), tudo local e de verdade, com o
 * simulador do emissor padrão (open_notas_br, 4680; DEC-69 — o E2E-05 deixou a Focus para o teste de contrato da reserva).
 *
 * A dona configura PELA TELA (estabelecimento, Lucro Presumido desde 01/01/2026, regra SINTÉTICA de ICMS interno 18 %,
 * certificado A1 de teste, emissor conectado em Integrações, CSC da NFC-e), cadastra 2 produtos e o cliente PJ contribuinte,
 * vende; "Emitir nota" → prévia com ICMS e PIS/COFINS conferidos (cenário 3 da C5) → "Confirmar e emitir" → "Autorizada"
 * com chave, protocolo e o selo "Simulação"; baixa XML (hash igual ao gravado) e PDF; a venda mostra a nota e não oferece
 * mais "Editar"; a parcela é recebida no Financeiro (F3) e o vínculo fica "Conferido"; cancela com justificativa →
 * "Cancelada" com protocolo; o evento contábil `fiscal.document.cancelled` existe; a NFC-e do PDV autoriza com consumidor
 * não identificado.
 *
 * Valores (cenário 3 da C5 — mesa de R$ 1.000,00 — mais 2 cadeiras de R$ 250,00): ICMS 18 % = R$ 180,00 + R$ 90,00;
 * PIS 0,65 % = R$ 6,50 + R$ 3,25; COFINS 3 % = R$ 30,00 + R$ 15,00; nota R$ 1.500,00.
 */
const TOTAL_CENTS = 150_000;
const CUSTOMER = new RegExp(CUSTOMER_NAME, "iu");

test.describe("F4-J2 venda → nota → XML/PDF → cancelamento", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("configura pela tela, emite a NF-e da venda no simulador, baixa XML/PDF, recebe, cancela e emite a NFC-e do PDV", async ({ page, context, isMobile }, testInfo) => {
    const company = companyFor("venda", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, user(company, "dono"));
    await configureFiscal(page, company);
    // Segredos (chave do emissor, certificado e senha, CSC) entram antes do traço.
    await connectSecrets(page, company);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("configuração pronta", async () => {
      await expectSetupReady(page);
    });

    await test.step("produtos com NCM e cliente PJ contribuinte", async () => {
      await createProduct(page, { name: "Mesa de madeira SINTETICO", sku: "MESA-J2", price: "1.000,00", ncm: "94036000" });
      await createProduct(page, { name: "Cadeira de madeira SINTETICO", sku: "CAD-J2", price: "250,00", ncm: "94016100" });
      await createCompanyCustomer(page);
      // F5-J2B-FIX: a venda exige estoque desde a F5 (2 cadeiras na venda, 1 no caixa).
      await stockProducts(page, [
        { product: "Mesa de madeira SINTETICO", qty: "10", totalCost: "5.000,00" },
        { product: CADEIRA.name, qty: "10", totalCost: "1.000,00" },
      ]);
    });

    let saleNumber = "";
    await test.step("venda de 2 produtos para o cliente PJ", async () => {
      saleNumber = await createSale(page, {
        customer: CUSTOMER_NAME,
        items: [
          { search: "Mesa", name: /Mesa de madeira SINTETICO/u, quantity: "1", price: "1.000,00" },
          { search: "Cadeira", name: /Cadeira de madeira SINTETICO/u, quantity: "2", price: "250,00" },
        ],
        totalCents: TOTAL_CENTS,
        operationNature: "Venda de mercadoria",
      });
      // Venda confirmada já não se edita (só Duplicar e Cancelar): a nota é que trava o cancelamento.
      await expect(saleDialog(page, saleNumber).getByRole("button", { name: "Editar" })).toHaveCount(0);
    });

    let documentId = "";
    let accessKey = "";
    await test.step("Emitir nota → prévia com ICMS e PIS/COFINS do cenário 3 → Autorizada com chave, protocolo e selo", async () => {
      await saleDialog(page, saleNumber).getByRole("button", { name: "Emitir nota" }).click();
      const preview = previewDialog(page, "NF-e");
      await expectPreviewTaxes(page, preview);
      await expect(preview).toContainText(SIMULATION_SEAL);
      documentId = await confirmIssue(page, preview);
      const progress = preview.getByRole("status", { name: "Situação da nota" });
      await expect(progress).toContainText(SIMULATION_SEAL);
      accessKey = (await progress.locator("dt", { hasText: "Chave de acesso" }).locator("xpath=following-sibling::dd[1]").innerText()).replace(/\D/gu, "");
      expect(accessKey).toMatch(/^\d{44}$/u);
      await expect(progress.locator("dt", { hasText: "Protocolo" }).locator("xpath=following-sibling::dd[1]")).toHaveText(/^\d{15}$/u);
      await preview.getByRole("button", { name: "Fechar" }).first().click();
    });

    let xmlSha = "";
    await test.step("detalhe da nota: baixar XML (hash igual ao gravado) e PDF", async () => {
      // Os arquivos são guardados pela rotina do worker fiscal (a tela diz "ainda estão sendo guardados" até ela rodar).
      await runFiscalWorker(page, company, "arquivo-fiscal-pendente");
      await openNote(page, documentId);
      await expect(page.locator("main")).toContainText("Autorizada");
      await expect(page.locator("main")).toContainText(SIMULATION_SEAL);
      await expect(noteField(page, "Chave de acesso")).toContainText(accessKey.slice(0, 4));
      const xml = await downloadNoteFile(page, "Baixar XML", testInfo.outputPath("nota-autorizada.xml"));
      expect(xml.bytes.toString("utf8")).toContain(accessKey);
      xmlSha = xml.sha256;
      expect(await recordedFileSha(page, company, documentId, "xml_autorizado")).toBe(xmlSha);
      const pdf = await downloadNoteFile(page, "Baixar PDF", testInfo.outputPath("nota-autorizada.pdf"));
      expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    });

    let saleLock = "";
    await test.step("a venda mostra a nota e fica travada (sem Editar nem Emitir; cancelar a venda é recusado)", async () => {
      await openRoute(page, "/dashboard/vendas?aba=vendas");
      await page.getByText(CUSTOMER).first().click();
      const sale = saleDialog(page, saleNumber);
      const linked = sale.getByRole("group", { name: "Nota fiscal ligada" });
      await expect(linked).toContainText("Autorizada");
      await expect(sale.getByRole("button", { name: "Editar" })).toHaveCount(0);
      await expect(sale.getByRole("button", { name: "Emitir nota" })).toHaveCount(0);
      const cancelSale = sale.getByRole("button", { name: "Cancelar venda" });
      if (await cancelSale.count()) {
        await cancelSale.click();
        const confirm = page.getByRole("alertdialog", { name: `Cancelar a venda nº ${saleNumber}?` });
        await confirm.getByLabel("Motivo do cancelamento").fill("Teste da trava pela nota SINTETICO");
        await confirm.getByRole("button", { name: "Cancelar venda" }).click();
        await expect(sale.getByRole("alert")).toBeVisible();
        saleLock = (await sale.getByRole("alert").innerText()).trim();
        await expect(sale).toContainText("Confirmada");
      } else {
        saleLock = "sem o botão Cancelar venda";
      }
      await sale.getByRole("button", { name: "Fechar" }).first().click();
    });

    let settlementRounds = 0;
    await test.step("recebimento da parcela no Financeiro (F3) → vínculo Conferido", async () => {
      await receiveSaleInstallment(page, isMobile, saleNumber);
      // A conferência nota × recebimento é a rotina do worker fiscal. FIX-O10D: uma rodada pode não passar do recebimento quando
      // há transação de escrita aberta no Postgres (limite seguro do cursor, FIX-O17); roda até o vínculo gravado ficar conferido.
      settlementRounds = await runSettlementCheckUntil(page, company, documentId);
      await openNote(page, documentId);
      const settlement = page.getByRole("region", { name: "Recebimento" });
      await expect(settlement).toContainText("Conferido");
      await expect(settlement).toContainText(formatCents(TOTAL_CENTS));
    });

    let cancelResult = "";
    await test.step("cancelar com justificativa → Cancelada com protocolo; evento contábil do cancelamento", async () => {
      await openNote(page, documentId);
      cancelResult = await cancelNote(page, "Cliente desistiu da compra SINTETICO, mercadoria nao saiu");
      await waitNoteStatus(page, documentId, /Cancelada/u);
      await expect(noteField(page, "Protocolo do cancelamento")).toHaveText(/\d{15}/u);
      await expect.poll(() => accountingEvents(page, company, documentId)).toContain("fiscal.document.cancelled");
      expect(await accountingEvents(page, company, documentId)).toContain("fiscal.document.authorized");
    });

    let nfceId = "";
    await test.step("NFC-e do PDV com consumidor não identificado", async () => {
      nfceId = await issueNfceFromPos(page);
      await openNote(page, nfceId);
      await expect(page.locator("main")).toContainText("Autorizada");
      await expect(noteField(page, "Cliente")).toHaveText("Consumidor não identificado");
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    const summary = {
      projeto: testInfo.project.name, venda: saleNumber, totalCentavos: TOTAL_CENTS, nfe: documentId, chave: accessKey, xmlSha256: xmlSha,
      travaDaVenda: saleLock, rodadasDaConferencia: settlementRounds, cancelamento: cancelResult, nfce: nfceId, errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)],
    };
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "venda-nota-cancelamento", [trace, testInfo.outputPath("nota-autorizada.xml"), testInfo.outputPath("nota-autorizada.pdf"), ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});

async function expectPreviewTaxes(page: Page, preview: Locator) {
  const items = preview.getByRole("list", { name: "Itens da nota" }).locator(":scope > li");
  await expect(items).toHaveCount(2);
  const line = (item: string, tax: RegExp) => items.filter({ hasText: item }).getByRole("list", { name: "Impostos do item" }).locator(":scope > li").filter({ hasText: tax });
  await expect(line("Mesa de madeira", /^ICMS/u)).toContainText(formatCents(18_000));
  await expect(line("Mesa de madeira", /^PIS/u)).toContainText(formatCents(650));
  await expect(line("Mesa de madeira", /^COFINS/u)).toContainText(formatCents(3_000));
  await expect(line("Cadeira de madeira", /^ICMS/u)).toContainText(formatCents(9_000));
  await expect(line("Cadeira de madeira", /^PIS/u)).toContainText(formatCents(325));
  await expect(line("Cadeira de madeira", /^COFINS/u)).toContainText(formatCents(1_500));
  const totals = preview.getByRole("group", { name: "Totais da nota" });
  await expect(totals).toContainText(formatCents(TOTAL_CENTS));
  await expect(preview).toContainText(CUSTOMER_NAME);
  void page;
}

/** Caixa (PDV): abre o caixa, vende a cadeira a consumidor não identificado, paga em dinheiro e emite a NFC-e do comprovante. */
async function issueNfceFromPos(page: Page): Promise<string> {
  // F5-J2B-FIX: o Caixa da F5 pede um terminal cadastrado e o turno aberto (e o pagamento informa a forma e o valor).
  await createTerminal(page, { name: "Caixa F4", code: "CXF4" });
  await openShift(page, "100,00");
  await scan(page, "CAD-J2");
  await payAndFinish(page, "dinheiro", "250,00");
  // A nota da venda do caixa sai pela aba "Vendas do turno" (botão "Nota fiscal"), como na F5.
  await openRoute(page, `${POS_PATH}?aba=vendas`);
  const sales = page.getByRole("list", { name: /Vendas do turno/u }).or(page.getByRole("table", { name: /Vendas do turno/u })).first();
  await sales.locator("li, tr").filter({ hasText: formatCents(25_000) }).first().getByRole("button", { name: "Nota fiscal" }).click();
  const issue = page.getByRole("button", { name: "Emitir NFC-e" }).first();
  await expect(issue).toBeVisible();
  await issue.click();
  const preview = previewDialog(page, "NFC-e");
  await expect(preview).toContainText("Consumidor não identificado");
  return confirmIssue(page, preview);
}
