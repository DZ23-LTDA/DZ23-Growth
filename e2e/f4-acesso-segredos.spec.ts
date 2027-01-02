import { expect, test, type Browser, type Page } from "@playwright/test";

import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  control,
  cscOf,
  login,
  openRoute,
  saveEvidence,
  secretsOf,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
  type F4UserKey,
} from "./helpers/f4-aceite";
import { CUSTOMER_NAME, createMesaSale, createSalesFixtures, createSalesperson, saleDialog } from "./helpers/f4-comercio";
import { SETTINGS_PATH, configureFiscal, connectSecrets, editRule } from "./helpers/f4-fiscal-setup";
import { confirmIssue, openNote, previewDialog } from "./helpers/f4-notas";

/**
 * F4-J2 passo 6 — acesso e segredos, com as pessoas de verdade da empresa (perfis prontos do servidor):
 *   - vendedor vê só a nota da venda DELE (a da dona não aparece na lista e o endereço dela é recusado) e não emite;
 *   - contador edita a regra de operação e NÃO troca o ambiente para produção (nem liga a emissão automática);
 *   - comprador busca e manifesta as recebidas e não emite (sem a aba de notas emitidas nem as vendas);
 *   - nenhum segredo (senha do certificado, chave do emissor, token, CSC, senhas) aparece na tela, nas respostas de rede
 *     gravadas no traço de cada pessoa nem nos logs da API e dos workers desta execução.
 */
const SELLER_NAME = "Vendedor F4";

async function personContext(browser: Browser, isMobile: boolean) {
  const context = await browser.newContext({
    locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block", baseURL: "http://localhost:4198",
    viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 }, isMobile, hasTouch: isMobile,
  });
  const blocked = await blockExternalNetwork(context);
  return { context, page: await context.newPage(), blocked };
}

/** Nenhum segredo no texto visível nem nos campos da tela aberta. */
async function expectNoSecretOnScreen(page: Page, company: F4Company) {
  const text = await page.locator("body").innerText();
  const values = await page.locator("input, textarea").evaluateAll((elements) => elements.map((element) => (element as HTMLInputElement).value));
  const screen = `${text}\n${values.join("\n")}`;
  const found = Object.entries(secretsOf(company)).filter(([key, value]) => !key.startsWith("senha:") && screen.includes(value)).map(([key]) => key);
  expect(found, `segredo na tela ${page.url()}`).toEqual([]);
}

/** Uma pessoa entra, o traço dela é gravado (e conferido) e o roteiro roda. */
async function asPerson(browser: Browser, isMobile: boolean, company: F4Company, key: F4UserKey, title: string, run: (page: Page) => Promise<void>) {
  const { context, page, blocked } = await personContext(browser, isMobile);
  try {
    await login(page, user(company, key));
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false, title });
    await run(page);
    const info = test.info();
    await stopTrace(context, info, `traco-${key}`, company);
    expect(blocked, `${key}: nada para fora`).toEqual([]);
  } finally {
    await context.close();
  }
}

test.describe("F4-J2 acesso e segredos", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("vendedor só as notas dele e não emite; contador edita regra e não liga produção; comprador manifesta e não emite; nenhum segredo à vista", async ({ page, context, browser, isMobile }, testInfo) => {
    const company = companyFor("acesso", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };
    await login(page, user(company, "dono"));
    await configureFiscal(page, company);
    await connectSecrets(page, company);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    const notes: Record<"vendedor" | "dona", string> = { vendedor: "", dona: "" };
    const sales: Record<"vendedor" | "dona", string> = { vendedor: "", dona: "" };
    await test.step("dona: vendedor ligado ao usuário, uma venda dele e uma dela, as duas com nota", async () => {
      await createSalesFixtures(page);
      await createSalesperson(page, { name: SELLER_NAME, email: user(company, "vendedor").email });
      for (const owner of ["vendedor", "dona"] as const) {
        const number = await createMesaSale(page, owner === "vendedor" ? SELLER_NAME : undefined);
        await saleDialog(page, number).getByRole("button", { name: "Emitir nota" }).click();
        const preview = previewDialog(page, "NF-e");
        notes[owner] = await confirmIssue(page, preview);
        sales[owner] = number;
        await preview.getByRole("button", { name: "Fechar" }).first().click();
        await page.keyboard.press("Escape");
      }
    });

    await test.step("tela da dona sem segredo (configurações, certificado, CSC e conexão do emissor)", async () => {
      await openRoute(page, SETTINGS_PATH);
      await expect(page.locator("#certificado")).toContainText("Titular");
      await expect(page.locator("#csc-nfce")).toContainText(cscOf(company).id.replace(/^0+/u, ""));
      await expectNoSecretOnScreen(page, company);
      await openRoute(page, "/dashboard/configuracoes/integracoes/open_notas_br");
      await expect(page.getByText("Integração conectada")).toBeVisible();
      await expectNoSecretOnScreen(page, company);
    });

    await test.step("vendedor: só a nota da venda dele; a da dona é recusada; não emite", async () => {
      await asPerson(browser, isMobile, company, "vendedor", "vendedor", async (seller) => {
        await openRoute(seller, "/dashboard/fiscal");
        const main = seller.locator("main");
        await expect(main).toContainText("Você vê só as notas das suas próprias operações.");
        // As duas notas da empresa são do mesmo cliente: o vendedor vê UMA linha (a da venda dele).
        await expect.poll(async () => (await main.innerText()).split(CUSTOMER_NAME).length - 1).toBe(1);
        await openNote(seller, notes.vendedor);
        await expect(seller.locator("main")).toContainText("Autorizada");
        await expect(seller.getByRole("group", { name: "Ações da nota" }).getByRole("button", { name: "Cancelar nota" })).toHaveCount(0);
        await seller.goto(`/dashboard/fiscal/${notes.dona}`);
        await expect(seller.locator("main")).toContainText(/Nota fiscal não encontrada|Sem permissão|não tem permissão/u);
        await openRoute(seller, "/dashboard/vendas?aba=vendas");
        await seller.getByText(new RegExp(CUSTOMER_NAME, "iu")).first().click();
        const sale = saleDialog(seller, sales.vendedor);
        await expect(sale.getByRole("group", { name: "Nota fiscal ligada" })).toContainText("Autorizada");
        await expect(sale.getByRole("button", { name: /^Emitir nota/u })).toHaveCount(0);
        summary.vendedor = { veNota: notes.vendedor, recusada: notes.dona };
        await expectNoSecretOnScreen(seller, company);
      });
    });

    await test.step("contador: edita a regra; não troca para produção nem liga a emissão automática", async () => {
      await asPerson(browser, isMobile, company, "contador", "contador", async (accountant) => {
        await openRoute(accountant, SETTINGS_PATH);
        await editRule(accountant, { rule: "Venda de mercadoria", fields: { "Quem validou (contador)": "Contador F4 CRC-SP 000000 SINTETICO" } });
        await expect(accountant.getByRole("list", { name: "Regras de NF-e" })).toContainText(/versão 3/u);
        const provider = accountant.locator("#emissor");
        await expect(provider.getByRole("button", { name: "Trocar para produção" })).toHaveCount(0);
        await expect(provider).toContainText("Só quem aprova as configurações fiscais troca o ambiente.");
        await expect(accountant.locator("#emissao-automatica").getByRole("button", { name: "Ligar a emissão automática" })).toHaveCount(0);
        await expectNoSecretOnScreen(accountant, company);
        summary.contador = { editouRegra: true, trocarParaProducao: "ausente", ligarEmissaoAutomatica: "ausente" };
      });
    });

    await test.step("comprador: busca e dá ciência nas recebidas; não emite", async () => {
      await asPerson(browser, isMobile, company, "comprador", "comprador", async (buyer) => {
        await openRoute(buyer, "/dashboard/fiscal");
        await expect(buyer.getByRole("tab", { name: "Recebidas" })).toHaveAttribute("aria-selected", "true");
        // FIX-O13 (11): o cabeçalho fala das recebidas (o comprador não vê as emitidas).
        await expect(buyer.locator("main")).toContainText("As notas recebidas dos fornecedores, com o prazo de manifestação de cada uma.");
        await expect(buyer.locator("main")).not.toContainText("As notas emitidas, com o estado de cada uma");
        // FIX-O13 (4): a 1ª busca é do PRÓPRIO comprador (sem ver as configurações fiscais; os estabelecimentos vêm da captura).
        const search = buyer.getByRole("button", { name: "Buscar agora" }).first();
        await expect(search).toBeEnabled();
        await search.click();
        await expect(buyer.getByRole("status").filter({ hasText: "Busca concluída" })).toBeVisible({ timeout: 60_000 });
        await buyer.getByRole("button", { name: "Ciência — Fornecedor SINTETICO Ltda" }).first().click();
        const dialog = buyer.getByRole("dialog", { name: "Ciência da operação" });
        await dialog.getByRole("button", { name: "Registrar ciência" }).click();
        await expect(dialog.getByRole("status")).toContainText("Manifestação registrada", { timeout: 60_000 });
        await dialog.getByRole("button", { name: "Fechar" }).first().click();
        await expect(buyer.getByRole("tab", { name: "Todas" })).toHaveCount(0);
        await buyer.goto("/dashboard/vendas?aba=vendas");
        await expect(buyer.getByRole("button", { name: /^Emitir nota/u })).toHaveCount(0);
        await expectNoSecretOnScreen(buyer, company);
        summary.comprador = { primeiraBusca: "feita pelo comprador", manifestou: "ciência", emitir: "ausente" };
      });
    });

    await test.step("nenhum segredo nos logs da API e dos workers desta execução", async () => {
      // A pilha confere com os segredos que ela mesma gerou (nada de segredo no pedido, que fica no traço).
      const result = await control<{ linhas: number; encontrados: string[] }>(page, "/segredos-no-log", { company: company.key });
      expect(result.linhas).toBeGreaterThan(0);
      expect(result.encontrados, "segredo no log").toEqual([]);
      summary.logs = result;
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "acesso-segredos", [trace, testInfo.outputPath("traco-vendedor.zip"), testInfo.outputPath("traco-contador.zip"), testInfo.outputPath("traco-comprador.zip"), ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
