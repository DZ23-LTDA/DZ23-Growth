import { expect, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F2_ENABLED,
  F2_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  checkCredit,
  companyFor,
  createCustomerByCnpj,
  login,
  navigate,
  openCustomer,
  openRoute,
  saveEvidence,
  setupSalespersonAndRule,
  startTrace,
  stopTrace,
  watchScreenErrors,
  type F2Company,
  type F2User,
} from "./helpers/f2-aceite";

/**
 * F2-J2 passo 4 — acesso, com o backend real decidindo (perfis prontos da A2, "só os seus").
 *
 * A dona prepara a empresa (clientes, um serviço, os dois vendedores ligados aos usuários, regra de
 * comissão de 5 % no faturamento e a consulta de crédito do cliente PJ). Cada vendedor, na própria
 * sessão, faz uma venda e cria uma oportunidade. Depois:
 *   - o Vendedor Um não vê a venda, a oportunidade, a comissão nem o resultado de busca da colega;
 *   - não vê o detalhe da consulta de crédito (pontuação e restrições);
 *   - o contador vê os relatórios e não cria venda (nem botão, nem a tela pelo endereço).
 */
type Session = { context: BrowserContext; page: Page; screenErrors: string[]; blocked: string[] };

async function openSession(browser: Browser, testInfo: TestInfo, user: F2User, isMobile: boolean, label: string): Promise<Session> {
  const context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    serviceWorkers: "block",
    viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    isMobile,
    hasTouch: isMobile,
    recordVideo: { dir: testInfo.outputPath(`video-${label}`), size: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } },
  });
  const blocked = await blockExternalNetwork(context);
  const page = await context.newPage();
  const screenErrors = await watchScreenErrors(page);
  await login(page, user);
  await startTrace(context, `${testInfo.title} — ${label} (${testInfo.project.name})`);
  return { context, page, screenErrors, blocked };
}

async function closeSession(session: Session, testInfo: TestInfo, label: string, company: F2Company): Promise<string[]> {
  await expect(session.page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
  const trace = await stopTrace(session.context, testInfo, `traco-${label}`, company);
  const video = session.page.video();
  await session.context.close();
  return [trace, ...(video ? [await video.path()] : [])];
}

async function createPersonCustomer(page: Page, name: string, phone: string) {
  await openRoute(page, "/dashboard/contatos?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo cliente" });
  await dialog.getByRole("textbox", { name: "Nome", exact: true }).fill(name);
  await dialog.getByRole("textbox", { name: "Telefone" }).fill(phone);
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

async function createService(page: Page) {
  await openRoute(page, "/dashboard/produtos");
  await page.getByRole("button", { name: "Novo produto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /^Novo (produto|serviço)$/u });
  await dialog.getByText("Serviço", { exact: true }).click();
  await dialog.getByLabel(/^Nome/u).first().fill("Consultoria J2");
  await dialog.getByLabel(/^Código \(SKU\)/u).first().fill("CONS-J2");
  await dialog.getByLabel(/^Preço de venda/u).first().fill("100,00");
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** O vendedor faz uma venda à vista para o próprio cliente, com ele como vendedor. */
async function sellAs(page: Page, seller: F2User, customer: string) {
  await openRoute(page, "/dashboard/vendas/novo?novo=venda");
  const form = page.getByRole("form", { name: "Nova venda" });
  await form.getByLabel("Cliente *", { exact: true }).fill(customer.slice(0, 10));
  await form.getByRole("button", { name: new RegExp(customer, "u") }).first().click();
  await form.getByLabel("Vendedor").selectOption({ label: seller.name });
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel("Item 1", { exact: true }).fill("Consultoria");
  await form.getByRole("button", { name: /Consultoria J2/u }).first().click();
  await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("100,00");
  await form.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(page).toHaveURL(/documento=/u);
  await expect(page.getByRole("dialog", { name: /^Venda nº \d+$/u })).toBeVisible();
}

async function createOpportunity(page: Page, title: string, customer: string) {
  await openRoute(page, "/dashboard/funil?novo=1");
  const dialog = page.getByRole("dialog", { name: "Nova oportunidade" });
  await dialog.getByRole("textbox", { name: "Título" }).fill(title);
  await dialog.getByRole("searchbox", { name: "Buscar cliente" }).fill(customer.slice(0, 10));
  await dialog.getByRole("option", { name: new RegExp(customer, "u") }).or(dialog.getByRole("button", { name: new RegExp(customer, "u") })).first().click();
  await dialog.getByRole("textbox", { name: "Valor estimado (R$)" }).fill("500,00");
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

async function searchFor(page: Page, term: string) {
  await openRoute(page, "/dashboard");
  await page.locator("h1").first().click();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Buscar no DZ23" });
  await dialog.getByRole("combobox", { name: "Buscar no DZ23" }).fill(term);
  return dialog;
}

test.describe("F2-J2 acesso do vendedor e do contador", () => {
  test.skip(!F2_ENABLED, F2_SKIP_REASON);

  test("vendedor só vê o que é dele (venda, oportunidade, comissão, busca, crédito); contador vê relatórios e não vende", async ({ browser, isMobile }, testInfo) => {
    const company = companyFor("acesso", testInfo);
    const { dono, vendedor: um, vendedor2: dois, contador } = company.users;
    const evidence: string[] = [];
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };

    await test.step("a dona prepara a empresa", async () => {
      const owner = await openSession(browser, testInfo, dono, isMobile, "dona");
      await createCustomerByCnpj(owner.page);
      await checkCredit(owner.page);
      await createPersonCustomer(owner.page, "Cliente do Um J2", "11970000001");
      await createPersonCustomer(owner.page, "Cliente da Dois J2", "11970000002");
      await createService(owner.page);
      await setupSalespersonAndRule(owner.page, [um, dois], { percent: "5", base: "faturamento", salesperson: null });
      summary.dona = { errosDeTela: owner.screenErrors, hostsDeFora: owner.blocked };
      evidence.push(...await closeSession(owner, testInfo, "dona", company));
    });

    await test.step("cada vendedor faz a sua venda e a sua oportunidade", async () => {
      const second = await openSession(browser, testInfo, dois, isMobile, "vendedora-dois");
      await sellAs(second.page, dois, "Cliente da Dois J2");
      await createOpportunity(second.page, "Oportunidade da Dois J2", "Cliente da Dois J2");
      summary.vendedoraDois = { errosDeTela: second.screenErrors, hostsDeFora: second.blocked };
      evidence.push(...await closeSession(second, testInfo, "vendedora-dois", company));
    });

    await test.step("Vendedor Um: só vê o que é dele", async () => {
      const first = await openSession(browser, testInfo, um, isMobile, "vendedor-um");
      const page = first.page;
      await sellAs(page, um, "Cliente do Um J2");
      await createOpportunity(page, "Oportunidade do Um J2", "Cliente do Um J2");

      // Vendas: a própria, não a da colega.
      await openRoute(page, "/dashboard/vendas?aba=vendas");
      await expect(page.getByText("Cliente do Um J2").first()).toBeVisible();
      await expect(page.getByText("Cliente da Dois J2")).toHaveCount(0);

      // Funil: a própria oportunidade, não a da colega.
      await openRoute(page, "/dashboard/funil");
      await expect(page.getByText("Oportunidade do Um J2").first()).toBeVisible();
      await expect(page.getByText("Oportunidade da Dois J2")).toHaveCount(0);

      // Comissões: só as suas (5 % de R$ 100,00), sem a da colega.
      await openRoute(page, "/dashboard/comissoes");
      await expect(page.getByText("Você vê só as suas comissões.")).toBeVisible();
      await expect(page.getByText(um.name).first()).toBeVisible();
      await expect(page.getByText(dois.name)).toHaveCount(0);
      await expect(page.getByRole("button", { name: /Pagar comissões/u })).toHaveCount(0);

      // Busca: acha a própria oportunidade e não a da colega.
      const own = await searchFor(page, "Oportunidade do Um");
      await expect(own.getByRole("option", { name: /Oportunidade do Um J2/u })).toBeVisible();
      await page.keyboard.press("Escape");
      const other = await searchFor(page, "Oportunidade da Dois");
      await expect(other.getByRole("status")).toBeVisible();
      await expect(other.getByRole("option", { name: /Oportunidade da Dois J2/u })).toHaveCount(0);
      await page.keyboard.press("Escape");

      // Crédito: vê a situação, não o detalhe da consulta (pontuação, restrições).
      await openCustomer(page);
      const ficha = page.getByRole("dialog", { name: /CLIENTE APROVADO/u });
      // F2-FIX17: a aba é obrigatória (antes um `if` deixava o teste passar sem ela) e a parte positiva é
      // provada: o vendedor VÊ a situação, e só ela.
      const creditTab = ficha.getByRole("tab", { name: "Crédito" });
      await expect(creditTab).toHaveCount(1);
      await creditTab.click();
      const panel = ficha.getByRole("tabpanel", { name: "Crédito" });
      await expect(panel).toContainText(/Situação:\s*(Sem consulta|Sem restrição|Atenção|Bloqueado)/u);
      await expect(panel).toContainText("Seu perfil mostra só a situação.");
      await expect(panel).not.toContainText(/pontuação 850/u);
      await expect(panel.getByRole("list", { name: "Consultas de crédito anteriores" })).toHaveCount(0);
      // F2-FIX18: o perfil pronto do vendedor não tem credit_checks — nem o bloco do histórico aparece.
      await expect(panel).not.toContainText("Consultas anteriores");
      summary.vendedorUm = { errosDeTela: first.screenErrors, hostsDeFora: first.blocked, abaCreditoVisivel: true };
      evidence.push(...await closeSession(first, testInfo, "vendedor-um", company));
    });

    await test.step("contador: vê relatórios e não cria venda", async () => {
      const accountant = await openSession(browser, testInfo, contador, isMobile, "contador");
      const page = accountant.page;
      // Relatórios abre com os números do Financeiro (as duas vendas de R$ 100,00 a receber). O bloco
      // "Vendas" pede `sales.ver`, que o perfil pronto do contador não tem (matriz da A2): fica de fora.
      await openRoute(page, "/dashboard/relatorios");
      await expect(page.getByRole("heading", { level: 1, name: "Relatórios" })).toBeVisible();
      const main = page.getByRole("main");
      // F6 (FIX-L1): o Resumo da empresa mostra o que está em aberto, a quantidade de faturas e a lista delas a um clique.
      await expect(main).toContainText(/Contas a receber em aberto\s*R\$\s*200,00/u);
      await expect(main).toContainText(/Faturas no período\s*2(?!\d)/u);
      await expect(page.getByRole("region", { name: "Vendas", exact: true })).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Funil de vendas" })).toContainText("Restrito ao seu perfil.");
      await main.getByRole("link", { name: "Ver a lista de Financeiro" }).click();
      // F3-J3: no razão (F3-C1) o título à vista chama-se só "Venda nº N" (sem "· parcela 1/1").
      await expect(main.getByText(/^Venda nº \d+$/u).filter({ visible: true })).toHaveCount(2);
      await expect(page.getByRole("region", { name: "Vendas", exact: true })).toHaveCount(0);
      // Não vende: "Nova venda" não está no menu Novo, e Vendas e o formulário pelo endereço dão
      // "sem permissão" (o perfil do contador não tem vendas).
      // (Sem nenhuma ação de criar, o botão "Novo" nem aparece para o contador.)
      const novo = page.getByRole("button", { name: "Novo", exact: true });
      summary.contadorTemBotaoNovo = (await novo.count()) > 0;
      if (summary.contadorTemBotaoNovo) {
        await novo.click();
        await expect(page.getByRole("menu", { name: "Novo" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Nova venda" })).toHaveCount(0);
        await page.keyboard.press("Escape");
      }
      for (const path of ["/dashboard/vendas", "/dashboard/vendas/novo?novo=venda"]) {
        await navigate(page, path);
        await expect(page.getByText(/O seu perfil de acesso não inclui esta tela/u).first()).toBeVisible();
        await expect(page.getByRole("form", { name: "Nova venda" })).toHaveCount(0);
      }
      summary.contador = { errosDeTela: accountant.screenErrors, hostsDeFora: accountant.blocked };
      evidence.push(...await closeSession(accountant, testInfo, "contador", company));
    });

    await saveEvidence(testInfo, "acesso-vendedor", evidence, summary);
    for (const who of ["dona", "vendedoraDois", "vendedorUm", "contador"]) {
      const result = summary[who] as { errosDeTela: string[]; hostsDeFora: string[] };
      expect(result.errosDeTela, `${who}: ScreenState de erro`).toEqual([]);
      expect([...new Set(result.hostsDeFora)], `${who}: pedido para fora`).toEqual([]);
    }
  });
});
