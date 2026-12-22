import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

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
  selectByText,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
} from "./helpers/f4-aceite";
import { configureFiscal, connectSecrets } from "./helpers/f4-fiscal-setup";
import { workerClockBeforeDeadline } from "./helpers/f4-recebidas-data";

/**
 * F4-J2 passo 4 — notas recebidas, contra o simulador do open_notas_br (2 documentos SINTÉTICOS por CNPJ: NF-e de
 * fornecedor em resumo e CT-e; JUNCAO-R27-W1: a NFS-e tomada saiu, porque o emissor de verdade não a distribui; prazo de manifestação da NF-e = emissão + 90 dias; a emissão é a de ONTEM, fixada pelo playwright.f4.config.ts — F5-J2B-FIX):
 *   "Buscar agora" traz as 2; ciência na NF-e → o XML completo chega e é baixado; "Lançar conta a pagar" com as parcelas
 *   do XML; "Operação não realizada" sem justificativa não sai (o botão de confirmar fica travado até a justificativa ter o
 *   mínimo); o alerta de prazo aparece depois da rotina `prazos-manifestacao` rodar com o relógio a 5 dias do prazo.
 */
const SUPPLIER = "Fornecedor SINTETICO Ltda";
const NFE_CENTS = 123_456;
/** 5 dias antes do prazo da NF-e do simulador (emissão + 90 dias), às 09h de Brasília: o aviso de 7 dias. */
const ALERT_NOW = workerClockBeforeDeadline(5);

function receivedRows(page: Page, isMobile: boolean): Locator {
  return isMobile ? page.getByTestId("fiscal-received-mobile-list").locator("article") : page.getByTestId("fiscal-received-table").locator("tbody tr");
}

function noteRow(page: Page, isMobile: boolean, issuer: string): Locator {
  return receivedRows(page, isMobile).filter({ hasText: issuer });
}

async function openReceived(page: Page) {
  await openRoute(page, "/dashboard/fiscal");
  await page.getByRole("tab", { name: "Recebidas" }).click();
}

test.describe("F4-J2 notas recebidas e manifestação", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("buscar agora, ciência com XML completo, conta a pagar do XML, não realizada exige justificativa e alerta de prazo", async ({ page, context, isMobile }, testInfo) => {
    const company = companyFor("recebidas", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, user(company, "dono"));
    await configureFiscal(page, company);
    await connectSecrets(page, company, { csc: false });
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };

    await test.step("Buscar agora traz a NF-e e o CT-e SINTÉTICOS", async () => {
      await openReceived(page);
      await page.getByRole("button", { name: "Buscar agora" }).first().click();
      await expect(page.getByRole("status").filter({ hasText: "Busca concluída" })).toBeVisible({ timeout: 60_000 });
      await expect(receivedRows(page, isMobile)).toHaveCount(2);
      await expect(noteRow(page, isMobile, SUPPLIER)).toContainText(formatCents(NFE_CENTS));
      summary.buscadas = await receivedRows(page, isMobile).count();
    });

    let xmlBytes = 0;
    await test.step("ciência na NF-e → XML completo", async () => {
      await noteRow(page, isMobile, SUPPLIER).getByRole("button", { name: `Ciência — ${SUPPLIER}` }).click();
      const dialog = page.getByRole("dialog", { name: "Ciência da operação" });
      await expect(dialog.getByRole("group", { name: "Resumo da ação" })).toContainText(SUPPLIER);
      await dialog.getByRole("button", { name: "Registrar ciência" }).click();
      await expect(dialog.getByRole("status")).toContainText("Manifestação registrada", { timeout: 60_000 });
      await dialog.getByRole("button", { name: "Fechar" }).first().click();
      const row = noteRow(page, isMobile, SUPPLIER);
      await expect(row).toContainText("Ciência registrada");
      // Depois da ciência, a distribuição traz a NF-e completa num NSU novo (FIX-O13: o simulador faz como a SEFAZ). "Buscar
      // agora" de novo esbarra no intervalo mínimo da fonte (1 h): quem traz é a rotina captura-recebidas, que no ar roda
      // sozinha — aqui com o relógio do worker 61 minutos à frente.
      const worker = await runFiscalWorker(page, company, "captura-recebidas", new Date(Date.now() + 61 * 60_000).toISOString());
      summary.segundaBusca = { rotina: "captura-recebidas", rodadas: worker.ticks.length };
      await openReceived(page);
      const download = noteRow(page, isMobile, SUPPLIER).getByRole("button", { name: `Baixar XML — ${SUPPLIER}` });
      await expect(download).toBeVisible({ timeout: 30_000 });
      const waiting = page.waitForEvent("download");
      await download.click();
      const target = testInfo.outputPath("nfe-recebida.xml");
      await (await waiting).saveAs(target);
      const xml = readFileSync(target, "utf8");
      // XML SINTÉTICO no leiaute da NF-e, conferido e guardado pelo app (chave, emitente, ambiente, marca do simulador).
      expect(xml).toMatch(/<nfeProc\b/u);
      expect(xml).toContain("SIMULADOR-DZ23");
      expect(xml).toMatch(/<dup><nDup>001<\/nDup>/u);
      xmlBytes = Buffer.byteLength(xml);
      summary.xmlCompleto = { bytes: xmlBytes };
    });
    await test.step("lançar conta a pagar com as parcelas do XML", async () => {
      await noteRow(page, isMobile, SUPPLIER).getByRole("button", { name: `Lançar conta a pagar — ${SUPPLIER}` }).click();
      const dialog = page.getByRole("dialog", { name: "Lançar conta a pagar" });
      await expect(dialog.getByRole("group", { name: "Resumo da conta a pagar" })).toContainText(formatCents(NFE_CENTS));
      const installments = dialog.getByLabel(/^Valor da parcela \d+ \(R\$\)$/u);
      // As duas duplicatas do XML (R$ 617,28 cada, a 30 e 60 dias da emissão) viram as parcelas sugeridas.
      await expect(installments).toHaveCount(2);
      const count = await installments.count();
      for (let index = 0; index < count; index += 1) await expect(installments.nth(index)).toHaveValue(/617,28/u);
      // A primeira opção é "Escolha…": a categoria é a primeira de verdade.
      await selectByText(dialog.getByLabel("Categoria"), /^(?!Escolha)/u);
      await dialog.getByRole("button", { name: "Lançar conta a pagar" }).click();
      const created = dialog.getByRole("status").filter({ hasText: "Conta a pagar lançada" });
      await expect(created).toContainText(formatCents(NFE_CENTS));
      await expect(created).toContainText(count === 1 ? "1 parcela" : `${count} parcelas`);
      await dialog.getByRole("button", { name: "Fechar" }).first().click();
      await expect(noteRow(page, isMobile, SUPPLIER).getByRole("link", { name: `Ver conta a pagar — ${SUPPLIER}` })).toBeVisible();
      summary.contaAPagar = { parcelas: count, totalCentavos: NFE_CENTS };
    });

    await test.step("Operação não realizada sem justificativa não sai", async () => {
      await noteRow(page, isMobile, SUPPLIER).getByRole("button", { name: `Operação não realizada — ${SUPPLIER}` }).click();
      const dialog = page.getByRole("dialog", { name: "Operação não realizada" });
      const justification = dialog.getByLabel(/^Justificativa da operação não realizada/u);
      await expect(justification).toBeVisible();
      await dialog.getByRole("checkbox").check();
      const submit = dialog.getByRole("button", { name: "Registrar operação não realizada" });
      await expect(submit).toBeDisabled();
      await justification.fill("curta");
      await expect(submit).toBeDisabled();
      await dialog.getByRole("button", { name: "Voltar" }).click();
      await expect(noteRow(page, isMobile, SUPPLIER)).toContainText("Ciência registrada");
      summary.naoRealizadaSemJustificativa = "botão travado; nada enviado";
    });

    await test.step("alerta de prazo: rotina prazos-manifestacao a 5 dias do prazo", async () => {
      const worker = await runFiscalWorker(page, company, "prazos-manifestacao", ALERT_NOW);
      await openReceived(page);
      const row = noteRow(page, isMobile, SUPPLIER);
      await expect(row).toContainText(/Aviso de 7 dias enviado/u);
      summary.alertaDePrazo = { relogioDoWorker: ALERT_NOW, rodadas: worker.ticks.length };
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "recebidas-manifestacao", [trace, testInfo.outputPath("nfe-recebida.xml"), ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
