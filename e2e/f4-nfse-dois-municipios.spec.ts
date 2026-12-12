import { expect, test, type Browser, type Page } from "@playwright/test";

import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  formatCents,
  login,
  saveEvidence,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
} from "./helpers/f4-aceite";
import { CUSTOMER_NAME, createCompanyCustomer, createSale, createService, saleDialog } from "./helpers/f4-comercio";
import { IBGE_RIO_DE_JANEIRO, IBGE_SAO_PAULO, connectSecrets, createDefaultRules, editRule, registerEstablishment, registerRegime } from "./helpers/f4-fiscal-setup";
import { SIMULATION_SEAL, cancelNote, confirmIssue, noteField, openNote, previewDialog, waitNoteStatus } from "./helpers/f4-notas";

/**
 * F4-J2 passo 3 — "NFS-e em dois municípios" (E2E-06), com o simulador do open_notas_br (DEC-69: o E2E-06 usa a NFS-e
 * municipal e a Nacional do mesmo emissor). Município X = São Paulo (matriz da empresa X, NFS-e municipal, padrão ABRASF
 * do simulador); município Y = Rio de Janeiro (a "empresa piloto" Y, NFS-e Nacional). Em cada empresa: regra de prestação
 * de serviço (LC 116 01.07, ISS 5 %), serviço com cTribNac e NBS, cliente PJ, venda e "Emitir nota" escolhendo o modelo
 * na prévia. A NFS-e de Y é cancelada.
 *
 * ISS retido: a tela da regra de operação NÃO tem o campo "ISS retido" (o servidor aceita `iss.retained`, a tela não
 * oferece) nem o perfil tem a retenção padrão — por isso o "título com retenção registrada" não é exercido pela tela aqui:
 * o spec confere que a nota sai sem retenção e com o líquido esperado igual ao valor (achado no relatório da J2).
 */
const SERVICE = { name: "Suporte técnico SINTETICO", sku: "SUP-J2", price: "1.000,00", lc116: "01.07", nbs: "115013000" };
// O cadastro do serviço pede o item no formato "01.07"; a regra de operação pede "0107" (4 dígitos). Os dois são o mesmo item.
const SERVICE_RULE = {
  rule: "Prestação de serviço",
  fields: { "Item da LC 116": "0107", "Código tributário do município": "0107", "Alíquota de ISS (%)": "5", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-SP 000000" },
};

async function prepareServiceCompany(page: Page, company: F4Company, city: string, uf: string) {
  // A IE SINTÉTICA é de SP; o prestador de serviço no RJ fica ISENTO de inscrição estadual.
  await registerEstablishment(page, { name: "Matriz SINTETICO", cnpj: company.cnpj, cityIbge: city, uf, ...(uf === "SP" ? {} : { stateRegistration: "ISENTO" }) });
  await registerRegime(page, { regime: "lucro_presumido", from: "2026-01-01" });
  await createDefaultRules(page);
  await editRule(page, SERVICE_RULE);
  await connectSecrets(page, company, { csc: false });
}

async function issueServiceNote(page: Page, model: "NFS-e — serviços (prefeitura)" | "NFS-e Nacional — serviços"): Promise<{ documentId: string; saleNumber: string }> {
  await createService(page, SERVICE);
  await createCompanyCustomer(page);
  const saleNumber = await createSale(page, {
    customer: CUSTOMER_NAME,
    items: [{ search: "Suporte", name: /Suporte técnico SINTETICO/u, quantity: "1", price: SERVICE.price }],
    totalCents: 100_000,
    operationNature: "Prestação de serviço",
  });
  await saleDialog(page, saleNumber).getByRole("button", { name: /^Emitir nota/u }).first().click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: /^Emitir NFS-e/u }) });
  const choice = dialog.getByLabel("Modelo da nota");
  if (await choice.count()) await choice.selectOption({ label: model });
  const title = model.startsWith("NFS-e Nacional") ? "NFS-e Nacional" : "NFS-e";
  const preview = previewDialog(page, title);
  const totals = preview.getByRole("group", { name: "Totais da nota" });
  await expect(totals).toContainText(formatCents(100_000));
  await expect(preview.getByRole("list", { name: "Itens da nota" })).toContainText(/ISS/u);
  await expect(preview).toContainText(SIMULATION_SEAL);
  const documentId = await confirmIssue(page, preview);
  await preview.getByRole("button", { name: "Fechar" }).first().click();
  return { documentId, saleNumber };
}

/** A segunda empresa num contexto à parte (mesmo tamanho de tela), com vídeo próprio. */
async function companyRun(browser: Browser, isMobile: boolean, videoDir: string, run: (page: Page) => Promise<void>): Promise<string | null> {
  const context = await browser.newContext({
    locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block", acceptDownloads: true, baseURL: "http://localhost:4198",
    viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 }, isMobile, hasTouch: isMobile,
    recordVideo: { dir: videoDir, size: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } },
  });
  const page = await context.newPage();
  try {
    await run(page);
  } finally {
    await context.close();
  }
  return (await page.video()?.path()) ?? null;
}

test.describe("F4-J2 NFS-e em dois municípios", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("município X (NFS-e municipal) e município Y (NFS-e Nacional, empresa piloto); a de Y é cancelada", async ({ page, context, browser, isMobile }, testInfo) => {
    const companyX = companyFor("nfse", testInfo);
    const companyY = companyFor("nfsey", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };

    // Empresa X: configuração e segredos antes do traço; a emissão dentro dele.
    await login(page, user(companyX, "dono"));
    await prepareServiceCompany(page, companyX, IBGE_SAO_PAULO, "SP");
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("município X: NFS-e municipal autorizada, sem retenção (líquido = valor)", async () => {
      const { documentId, saleNumber } = await issueServiceNote(page, "NFS-e — serviços (prefeitura)");
      await openNote(page, documentId);
      await expect(page.locator("main")).toContainText("Autorizada");
      await expect(noteField(page, "Código de verificação")).not.toHaveText("");
      await expect(noteField(page, "Valor da nota")).toContainText(formatCents(100_000));
      await expect(noteField(page, "Líquido esperado")).toContainText(formatCents(100_000));
      await expect(noteField(page, "Retenções")).toHaveCount(0);
      summary.municipioX = { ibge: IBGE_SAO_PAULO, modelo: "nfse", venda: saleNumber, nota: documentId };
    });

    let videoY: string | null = null;
    await test.step("município Y (empresa piloto): NFS-e Nacional autorizada e cancelada", async () => {
      videoY = await companyRun(browser, isMobile, testInfo.outputPath("video-empresa-y"), async (other) => {
        const otherBlocked = await blockExternalNetwork(other.context());
        await login(other, user(companyY, "dono"));
        await prepareServiceCompany(other, companyY, IBGE_RIO_DE_JANEIRO, "RJ");
        const { documentId, saleNumber } = await issueServiceNote(other, "NFS-e Nacional — serviços");
        await openNote(other, documentId);
        await expect(other.locator("main")).toContainText("Autorizada");
        const cancel = await cancelNote(other, "Servico nao prestado ao tomador SINTETICO, cancelamento");
        await waitNoteStatus(other, documentId, /Cancelada/u);
        // A NFS-e Nacional cancelada mostra quando foi cancelada (o simulador do evento de cancelamento da NFS-e não devolve
        // protocolo do cancelamento, e a tela só mostra a linha quando há).
        await expect(noteField(other, "Cancelada em")).not.toHaveText("");
        expect(otherBlocked, "empresa Y sem pedido para fora").toEqual([]);
        summary.municipioY = { ibge: IBGE_RIO_DE_JANEIRO, modelo: "nfse_nacional", venda: saleNumber, nota: documentId, cancelamento: cancel };
      });
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", companyX);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "nfse-dois-municipios", [trace, ...(video ? [await video.path()] : []), ...(videoY ? [videoY] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
