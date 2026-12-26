import { expect, test, type Page } from "@playwright/test";

import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  brDate,
  companyFor,
  dbSelect,
  formatCents,
  isoDay,
  login,
  openRoute,
  saveEvidence,
  selectByText,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
} from "./helpers/f4-aceite";
import { CUSTOMER_NAME, MESA, createMesaSale, createSalesFixtures, saleDialog } from "./helpers/f4-comercio";
import { SETTINGS_PATH, configureFiscal, connectSecrets } from "./helpers/f4-fiscal-setup";
import { confirmIssue, noteField, openNote, previewDialog, receiveSaleInstallment, runAutoIssuePastSettlement } from "./helpers/f4-notas";

/**
 * F4-J2 passo 5 — Reforma Tributária (E2E-19, parte F4), com o catálogo oficial carregado pelos scripts do projeto:
 *   1. nota com fato gerador em 2026: a prévia e o detalhe mostram CBS 0,9 % e IBS estadual 0,1 % do ano-teste, só em
 *      destaque, com a FONTE (LC 214/2025, art. 346 e 343) — cenário 3 da C5: base R$ 783,50, CBS R$ 7,05, IBS-UF R$ 0,78;
 *   2. simulação com fato gerador em 2027: CBS de 10,4 % com a fonte (Resolução do Senado 61/2026); com fato gerador em 2028, cuja
 *      resolução ainda não saiu, a tela mostra "Aguardando ato oficial" e nenhum valor (nenhuma alíquota inventada);
 *   3. nota emitida às 23h30 de 31/12/2026 no fuso do estabelecimento (America/Sao_Paulo = 02h30 de 01/01/2027 em UTC):
 *      a emissão automática roda no worker com o relógio FIXO nesse instante; a nota sai autorizada com a regra de 2026
 *      (CBS 0,9 %), não a de 2027 (que recusaria). A data do fato da NF-e da venda é a data da VENDA (hoje), não a do
 *      instante da emissão — por isso a fronteira 23h30 × 02h30 UTC não é dirigível pela tela (PARTIAL no README).
 */
const EMITTED_AT_2330 = "2027-01-01T02:30:00.000Z";

async function saleId(page: Page, company: F4Company, number: string): Promise<string> {
  const rows = await dbSelect<{ id: string }>(page, company, "SELECT id FROM public.sales_documents WHERE kind = 'venda' AND number = $1", [Number(number)]);
  return rows[0]!.id;
}

test.describe("F4-J2 Reforma: 2026 com fonte, 2027 com a resolução do Senado, 2028 aguardando ato oficial, 23h30 de 31/12", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("CBS/IBS do ano-teste com a fonte, simulação de 2027 com fonte, de 2028 sem ato oficial e a virada do ano no fuso do estabelecimento", async ({ page, context, isMobile }, testInfo) => {
    const company = companyFor("reforma", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, user(company, "dono"));
    await configureFiscal(page, company);
    await connectSecrets(page, company, { csc: false });
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    await createSalesFixtures(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };

    let documentId = "";
    await test.step("nota de 2026: CBS e IBS do ano-teste, só destaque, com a fonte", async () => {
      const number = await createMesaSale(page);
      await saleDialog(page, number).getByRole("button", { name: "Emitir nota" }).click();
      const preview = previewDialog(page, "NF-e");
      const taxes = preview.getByRole("list", { name: "Impostos do item" }).locator(":scope > li");
      const cbs = taxes.filter({ hasText: /^CBS/u });
      await expect(cbs).toContainText(formatCents(705));
      await expect(cbs).toContainText(formatCents(78_350));
      await expect(cbs).toContainText("Só informativo");
      await expect(cbs).toContainText(/Fonte: .*Lei Complementar nº 214/u);
      // IBS estadual 0,1 % de R$ 783,50 = R$ 0,78 (a fonte de outra linha também cita "IBS estadual": filtra pelo valor).
      await expect(taxes.filter({ hasText: /^IBS/u }).filter({ hasText: formatCents(78) })).toHaveCount(1);
      documentId = await confirmIssue(page, preview);
      await preview.getByRole("button", { name: "Fechar" }).first().click();
      await openNote(page, documentId);
      const table = page.getByRole("region", { name: "Impostos da nota" });
      // FIX-O13 (item 6): cada item aparece pela descrição (do cálculo gravado), nunca pelo id interno.
      await expect(table.getByRole("heading", { level: 3 }).first()).toContainText(/Mesa/u);
      await expect(table).not.toContainText(/Item [0-9a-f]{8}-[0-9a-f]{4}-/u);
      // Tabela no computador, lista no celular (a ordem do texto muda): confere cada parte.
      const cbsLine = table.locator("tr, li").filter({ hasText: /^\s*CBS/u }).first();
      for (const piece of ["0,9 %", "R$ 7,05", "art. 346"]) await expect(cbsLine).toContainText(piece);
      await openRoute(page, "/dashboard/fiscal");
      await page.getByRole("tab", { name: "Reforma Tributária" }).click();
      const byNote = isMobile ? page.getByTestId("reforma-notes-mobile") : page.getByRole("table", { name: "IBS e CBS por nota emitida" });
      await expect(byNote).toContainText(formatCents(100_000));
      summary.nota2026 = { nota: documentId, cbsCentavos: 705, ibsUfCentavos: 78, base: 78_350 };
    });

    let simulation = "";
    await test.step("simulação: 2027 com a CBS da resolução do Senado; 2028 aguardando ato oficial", async () => {
      await openRoute(page, "/dashboard/fiscal");
      await page.getByRole("tab", { name: "Reforma Tributária" }).click();
      const form = page.getByRole("form", { name: "Simulador por item" });
      await form.getByLabel("Tipo de item").selectOption("produto");
      await selectByText(form.getByLabel("Regra de operação"), "Venda de mercadoria");
      // FIX-O13 (item 9): as regras de operação são pedidas na DATA DO FATO simulada, não na de hoje.
      const rulesOnFactDate = page.waitForRequest((request) => request.url().includes("/api/fiscal/operation-rules") && request.url().includes("on=2027-03-10"));
      await form.getByLabel("Data do fato gerador").fill("2027-03-10");
      await rulesOnFactDate;
      await form.getByLabel("Descrição do item").fill(MESA.name);
      await form.getByLabel("NCM").fill(MESA.ncm);
      await form.getByLabel("Quantidade").fill("1");
      await form.getByLabel("Valor unitário (R$)").fill("1000,00");
      await form.getByLabel("UF do destinatário").selectOption("SP");
      await form.getByRole("button", { name: "Simular" }).click();
      const outcome = page.getByRole("region", { name: "Resultado da simulação" }).or(page.getByRole("alert").filter({ hasText: "Não foi possível simular" }));
      await expect(outcome).toBeVisible({ timeout: 30_000 });
      await expect(outcome).toContainText(/10,4 ?%/u);
      await expect(outcome).toContainText("Resolução do Senado Federal nº 61");
      await expect(outcome).not.toContainText("Aguardando ato oficial");
      simulation = (await outcome.innerText()).replace(/\s+/gu, " ").slice(0, 400);
      summary.simulacao2027 = simulation;
      // A CBS de cada ano depende da sua resolução: a de 2028 ainda não saiu, e nenhuma alíquota é suposta.
      await form.getByLabel("Data do fato gerador").fill("2028-03-10");
      await form.getByRole("button", { name: "Simular" }).click();
      await expect(outcome).toContainText("Aguardando ato oficial", { timeout: 30_000 });
      await expect(outcome).not.toContainText(/10,5 ?%|10,4 ?%/u);
    });

    await test.step("nota emitida às 23h30 de 31/12/2026 (fuso do estabelecimento) usa a regra de 2026", async () => {
      await openRoute(page, SETTINGS_PATH);
      const section = page.locator("#emissao-automatica");
      await section.getByRole("button", { name: "Ligar a emissão automática" }).click();
      const dialog = page.getByRole("dialog", { name: "Ligar a emissão automática" });
      await dialog.getByLabel("Ao receber o pagamento").check();
      await dialog.getByLabel("NF-e (produtos)").check();
      await dialog.getByRole("button", { name: "Ver o texto da autorização" }).click();
      await dialog.getByLabel("Li o texto acima e concordo em ligar a emissão automática.").check();
      await dialog.getByRole("button", { name: "Confirmar e ligar" }).click();
      await expect(dialog).toBeHidden();

      const number = await createMesaSale(page);
      await page.keyboard.press("Escape");
      const id = await saleId(page, company, number);
      await receiveSaleInstallment(page, isMobile, number);
      await runAutoIssuePastSettlement(page, company, () => EMITTED_AT_2330);
      const notes = await dbSelect<{ id: string; fact_date: string; canonical_status: string }>(page, company,
        "SELECT id, to_char(fact_date, 'YYYY-MM-DD') AS fact_date, canonical_status FROM public.fiscal_documents WHERE origin_kind = 'venda' AND origin_id = $1", [id]);
      expect(notes).toHaveLength(1);
      // A data do fato da NF-e da venda é a DATA DA VENDA (fuso do estabelecimento), não o instante da emissão: a nota emitida
      // pelo worker às 02h30 UTC de 01/01/2027 (23h30 de 31/12 em Brasília) sai com a data da venda e a regra de 2026 — nunca a
      // de 2027, que recusaria. A fronteira 23h30 × 02h30 UTC em si não é dirigível pela tela (achado no README).
      expect(notes[0]!.canonical_status).toBe("autorizada");
      expect(notes[0]!.fact_date).toBe(isoDay(0));
      await openNote(page, notes[0]!.id);
      await expect(noteField(page, "Data do fato")).toHaveText(brDate(isoDay(0)));
      const table = page.getByRole("region", { name: "Impostos da nota" });
      await expect(table.locator("tr, li").filter({ hasText: /^\s*CBS/u }).first()).toContainText("0,9 %");
      await expect(table.locator("tr, li").filter({ hasText: /^\s*CBS/u }).first()).toContainText("art. 346");
      summary.virada = { emitidaEm: EMITTED_AT_2330, fusoDoEstabelecimento: "America/Sao_Paulo", dataDoFato: notes[0]!.fact_date, situacao: notes[0]!.canonical_status, cliente: CUSTOMER_NAME };
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "reforma-cenarios", [trace, ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
