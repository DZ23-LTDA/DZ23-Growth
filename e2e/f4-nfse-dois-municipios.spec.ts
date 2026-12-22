import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  dbSelect,
  formatCents,
  login,
  openRoute,
  saveEvidence,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
} from "./helpers/f4-aceite";
import { CUSTOMER_NAME, createCompanyCustomer, createCompanyCustomerManual, createSale, createService, saleDialog } from "./helpers/f4-comercio";
import { IBGE_RIO_DE_JANEIRO, IBGE_SAO_PAULO, SETTINGS_PATH, connectSecrets, createDefaultRules, editRule, registerEstablishment, registerRegime } from "./helpers/f4-fiscal-setup";
import { SIMULATION_SEAL, cancelNote, confirmIssue, expectIssueRefused, noteField, openNote, previewDialog, waitNoteStatus } from "./helpers/f4-notas";

/**
 * F4-J2 passo 3 — "NFS-e em dois municípios" (E2E-06), com o simulador do open_notas_br. Em cada empresa: regra de prestação de
 * serviço (LC 116 01.07, ISS 5 %), serviço com cTribNac e NBS, cliente PJ, venda e "Emitir nota" escolhendo o modelo na prévia.
 *
 * JUNCAO-R27-W1: o emissor de verdade (contrato publicado, prova em evidencias/R27/B0 e JUNCAO-W1) faz MENOS do que o simulador antigo:
 *   - município X (São Paulo, NFS-e da prefeitura): não tem emissor. A tela avisa antes de confirmar, com o que fazer, e nada sai;
 *   - município Y (Rio, NFS-e Nacional, empresa do Simples): sai sem retenção e é cancelada; com ISS retido o emissor não tem campo, e a tela
 *     diz para emitir no site do Emissor Nacional. A retenção continua calculada na prévia (R$ 50,00; líquido R$ 950,00).
 * PERDA registrada na RTM (REQ-F4-003, 004, 091 e 157): NFS-e municipal e NFS-e com retenção não saem hoje pelo emissor padrão.
 */
const SERVICE = { name: "Suporte técnico SINTETICO", sku: "SUP-J2", price: "1.000,00", lc116: "01.07", nbs: "115013000" };
// O cadastro do serviço pede o item no formato "01.07"; a regra de operação pede "0107" (4 dígitos). Os dois são o mesmo item.
const SERVICE_RULE = {
  rule: "Prestação de serviço",
  fields: { "Item da LC 116": "0107", "Código tributário do município": "0107", "Alíquota de ISS (%)": "5", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-SP 000000" },
};

/** No Simples a NFS-e de 2026 vai sem IBS/CBS: com o cClassTrib na regra, o emissor não tem onde receber o grupo e a nota seria recusada. */
function ruleFor(regime?: string) {
  if (regime !== "simples_nacional") return SERVICE_RULE;
  const { "cClassTrib (IBS/CBS)": _unused, ...fields } = SERVICE_RULE.fields;
  return { ...SERVICE_RULE, fields };
}

async function prepareServiceCompany(page: Page, company: F4Company, city: string, uf: string, options: { regime?: "lucro_presumido" | "simples_nacional" } = {}) {
  // A IE SINTÉTICA é de SP; o prestador de serviço no RJ fica ISENTO de inscrição estadual.
  await registerEstablishment(page, { name: "Matriz SINTETICO", cnpj: company.cnpj, cityIbge: city, uf, ...(uf === "SP" ? {} : { stateRegistration: "ISENTO" }) });
  await registerRegime(page, { regime: options.regime ?? "lucro_presumido", from: "2026-01-01" });
  await createDefaultRules(page);
  await editRule(page, ruleFor(options.regime));
  await connectSecrets(page, company, { csc: false });
}

type ServiceModel = "NFS-e — serviços (prefeitura)" | "NFS-e Nacional — serviços";

/** Venda do serviço (R$ 1.000,00) e a prévia da NFS-e no modelo pedido, com o ISS e, se houver, a retenção calculada pelo SERVIDOR. */
async function openServicePreview(page: Page, model: ServiceModel, withheldCents = 0): Promise<{ preview: Locator; saleNumber: string }> {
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
  const preview = previewDialog(page, model.startsWith("NFS-e Nacional") ? "NFS-e Nacional" : "NFS-e");
  const totals = preview.getByRole("group", { name: "Totais da nota" });
  await expect(totals).toContainText(formatCents(100_000));
  if (withheldCents) {
    await expect(totals).toContainText("Retenções");
    await expect(totals).toContainText(formatCents(withheldCents));
    await expect(totals).toContainText(formatCents(100_000 - withheldCents));
    await expect(preview).toContainText("Retido pelo tomador");
  }
  await expect(preview.getByRole("list", { name: "Itens da nota" })).toContainText(/ISS/u);
  await expect(preview).toContainText(SIMULATION_SEAL);
  return { preview, saleNumber };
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

  test("município X (NFS-e municipal sem emissor: a tela diz o que fazer) e município Y (NFS-e Nacional do Simples sai e é cancelada; com ISS retido, não sai)", async ({ page, context, browser, isMobile }, testInfo) => {
    const companyX = companyFor("nfse", testInfo);
    const companyY = companyFor("nfsey", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };

    // Empresa X: configuração e segredos antes do traço; a emissão dentro dele.
    await login(page, user(companyX, "dono"));
    await prepareServiceCompany(page, companyX, IBGE_SAO_PAULO, "SP");
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("município X: a NFS-e da prefeitura não tem emissor; o aviso com o que fazer aparece antes e depois de confirmar, e nada sai", async () => {
      await createService(page, SERVICE);
      await createCompanyCustomer(page);
      const { preview, saleNumber } = await openServicePreview(page, "NFS-e — serviços (prefeitura)");
      const note = preview.getByRole("note").filter({ hasText: "A NFS-e municipal ainda não tem emissor" });
      await expect(note).toContainText("emita no site da prefeitura");
      const refusal = await expectIssueRefused(page, companyX, preview, /NFS-e municipal ainda não tem emissor/u);
      expect(refusal).toContain("emita no site da prefeitura");
      expect(await dbSelect(page, companyX, "SELECT id FROM public.fiscal_documents WHERE canonical_status = 'autorizada'")).toEqual([]);
      summary.municipioX = { ibge: IBGE_SAO_PAULO, modelo: "nfse", venda: saleNumber, naoSaiu: refusal };
    });

    let videoY: string | null = null;
    await test.step("município Y (empresa do Simples): NFS-e Nacional sem retenção autorizada e cancelada com protocolo; com ISS retido, recusada com o que fazer", async () => {
      videoY = await companyRun(browser, isMobile, testInfo.outputPath("video-empresa-y"), async (other) => {
        const otherBlocked = await blockExternalNetwork(other.context());
        await login(other, user(companyY, "dono"));
        await prepareServiceCompany(other, companyY, IBGE_RIO_DE_JANEIRO, "RJ", { regime: "simples_nacional" });
        await createService(other, SERVICE);
        await createCompanyCustomerManual(other, { street: "Rua da Assembleia", number: "10", district: "Centro", city: "Rio de Janeiro", uf: "RJ", cityIbge: IBGE_RIO_DE_JANEIRO, postalCode: "20011000" });
        const { preview, saleNumber } = await openServicePreview(other, "NFS-e Nacional — serviços");
        const documentId = await confirmIssue(other, preview);
        await preview.getByRole("button", { name: "Fechar" }).first().click();
        await openNote(other, documentId);
        await expect(other.locator("main")).toContainText("Autorizada");
        await expect(noteField(other, "Valor da nota")).toContainText(formatCents(100_000));
        await expect(noteField(other, "Líquido esperado")).toContainText(formatCents(100_000));
        await expect(noteField(other, "Retenções")).toHaveCount(0);
        const cancel = await cancelNote(other, "Servico nao prestado ao tomador SINTETICO, cancelamento");
        await waitNoteStatus(other, documentId, /Cancelada/u);
        await expect(noteField(other, "Cancelada em")).not.toHaveText("");
        // FIX-O13 (7b): o simulador devolve o protocolo do evento de cancelamento da NFS-e Nacional e a tela mostra.
        await expect(noteField(other, "Protocolo do cancelamento")).toHaveText(/^\d{15}$/u);
        const protocol = await noteField(other, "Protocolo do cancelamento").innerText();

        // ISS retido pelo tomador: a prévia calcula (5 % de R$ 1.000,00) e o emissor não tem campo para a retenção.
        await openRoute(other, SETTINGS_PATH);
        const simplesRule = ruleFor("simples_nacional");
        await editRule(other, { ...simplesRule, fields: { ...simplesRule.fields, "ISS retido pelo tomador": "sim" } });
        const withheldCents = 5_000;
        const retained = await openServicePreview(other, "NFS-e Nacional — serviços", withheldCents);
        const refusal = await expectIssueRefused(other, companyY, retained.preview, /O que fazer: emita esta nota no site do Emissor Nacional/u);
        expect(refusal).toContain("ISS retido");
        expect(otherBlocked, "empresa Y sem pedido para fora").toEqual([]);
        summary.municipioY = {
          ibge: IBGE_RIO_DE_JANEIRO, modelo: "nfse_nacional", venda: saleNumber, nota: documentId, clienteCadastradoAMao: true, cancelamento: cancel, protocoloDoCancelamento: protocol,
          comIssRetido: { venda: retained.saleNumber, issRetidoCents: withheldCents, liquidoEsperadoCents: 100_000 - withheldCents, naoSaiu: refusal },
        };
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
