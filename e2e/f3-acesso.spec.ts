import { expect, type Browser, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import { setupSalespersonAndRule } from "./helpers/f2-aceite";
import {
  F3_ENABLED,
  F3_SKIP_REASON,
  blockExternalNetwork,
  companyFor,
  createBankAccount,
  createPersonCustomer,
  createSimpleTitle,
  dbSelect,
  expectCleanRun,
  isoDay,
  login,
  openRoute,
  runFinanceWorker,
  saveEvidence,
  startTrace,
  stopTrace,
  watchScreenErrors,
  type F3User,
} from "./helpers/f3-aceite";

/**
 * F3-J2 passo 5 — acesso, tudo local e de verdade.
 *
 * Preparo pela dona: os dois vendedores ligados aos usuários (Config › Vendas), uma venda para cada um (o título
 * da venda é do vendedor), cobrança (boleto com Pix) nas duas parcelas e a régua rodada no dia do vencimento (um
 * lembrete por parcela); contas "Conta X" e "Conta Y" com um recebimento em cada; o perfil "Financeiro só da
 * conta X" (cópia do Financeiro com o escopo de conta bancária) aplicado à pessoa "Financeiro Restrito".
 *   - vendedor (só os seus): vê o título, a cobrança e o lembrete da própria venda e NÃO vê os da colega; não
 *     vê "Pagamentos em lote" (nem no menu, nem pelo endereço);
 *   - perfil restrito à Conta X: não vê a Conta Y no saldo (Contas bancárias), na conciliação, nem no fluxo
 *     (aviso "Você vê só parte da empresa");
 *   - contador: vê o fluxo e o DRE e não lança (sem "Conta a receber"/"Conta a pagar" nem "Nova conta").
 * A página pública da cobrança sem dado pessoal é provada no passo 3 (f3-cobranca-baixa.spec.ts).
 */
const CLIENTE_UM = "Cliente do Vendedor Um J2";
const CLIENTE_DOIS = "Cliente da Vendedora Dois J2";

async function asUser(browser: Browser, user: F3User, isMobile: boolean) {
  const context = await browser.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block", viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
  const blocked = await blockExternalNetwork(context);
  const page = await context.newPage();
  const errors = await watchScreenErrors(page);
  await login(page, user);
  return { page, blocked, errors, close: () => context.close() };
}

async function sellFor(page: Page, sellerName: string, customer: string) {
  await openRoute(page, "/dashboard/vendas/novo?novo=venda");
  const form = page.getByRole("form", { name: "Nova venda" });
  await form.getByLabel("Cliente *", { exact: true }).fill(customer.slice(0, 12));
  await form.getByRole("button", { name: new RegExp(customer, "u") }).first().click();
  await form.getByLabel("Vendedor").selectOption({ label: sellerName });
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel("Item 1", { exact: true }).fill("Consultoria");
  await form.getByRole("button", { name: /Consultoria J2/u }).first().click();
  await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("100,00");
  await form.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(page.getByRole("dialog", { name: /^Venda nº \d+$/u })).toBeVisible();
}

async function chargeSaleOf(page: Page, customer: string) {
  await openRoute(page, "/dashboard/cobrancas");
  await page.getByRole("button", { name: "Nova cobrança" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Cobrar" });
  await dialog.locator("label").filter({ hasText: customer }).first().click();
  await dialog.locator("label").filter({ has: page.getByText("Boleto com Pix", { exact: true }) }).first().click();
  await dialog.getByRole("button", { name: "Gerar cobrança" }).click();
  await expect(dialog.getByText("Cobrança gerada")).toBeVisible();
  await dialog.getByRole("button", { name: "Pronto" }).click();
}

test.describe("F3-J2 acesso", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("vendedor só os seus (título, cobrança, lembrete; sem lote); perfil da Conta X; contador vê e não lança", async ({ page, context, browser, isMobile }, testInfo) => {
    const company = companyFor("acesso", testInfo);
    const today = isoDay(0);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = { hoje: today };
    const others: string[] = [];
    const otherErrors: string[] = [];

    await test.step("preparo (dona): contas X e Y com um recebimento em cada", async () => {
      await createBankAccount(page, { name: "Conta X", openingBalance: "100,00", openingDate: `${today.slice(0, 7)}-01`, main: true });
      await createBankAccount(page, { name: "Conta Y", openingBalance: "900,00", openingDate: `${today.slice(0, 7)}-01` });
      await createSimpleTitle(page, { direction: "receber", description: "Recebimento na conta X J2", amount: "100,00", dueDate: today, category: "Prestação de serviços", account: "Conta X", paidOn: today });
      await createSimpleTitle(page, { direction: "receber", description: "Recebimento na conta Y J2", amount: "200,00", dueDate: today, category: "Prestação de serviços", account: "Conta Y", paidOn: today });
    });

    await test.step("preparo (dona): vendedores ligados, uma venda para cada, cobrança nas duas e a régua do dia", async () => {
      await setupSalespersonAndRule(page, [company.users.vendedor, company.users.vendedor2], { percent: "5", base: "recebimento", salesperson: null });
      await createPersonCustomer(page, { name: CLIENTE_UM, cpf: "123.456.789-09", email: "cliente.um.j2@exemplo.test" });
      await createPersonCustomer(page, { name: CLIENTE_DOIS, cpf: "529.982.247-25", email: "cliente.dois.j2@exemplo.test" });
      await openRoute(page, "/dashboard/produtos");
      await page.getByRole("button", { name: "Novo produto", exact: true }).click();
      const item = page.getByRole("dialog", { name: /^Novo (produto|serviço)$/u });
      await item.getByText("Serviço", { exact: true }).click();
      await item.getByLabel(/^Nome/u).first().fill("Consultoria J2");
      await item.getByLabel(/^Código \(SKU\)/u).first().fill("CONS-F3-J2");
      await item.getByLabel(/^Preço de venda/u).first().fill("100,00");
      await item.getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(item).toBeHidden();
      await sellFor(page, company.users.vendedor.name, CLIENTE_UM);
      await sellFor(page, company.users.vendedor2.name, CLIENTE_DOIS);
      await chargeSaleOf(page, CLIENTE_UM);
      await chargeSaleOf(page, CLIENTE_DOIS);
      const dues = await dbSelect<{ due: string }>(page, company.key,
        "select distinct to_char(i.due_date, 'YYYY-MM-DD') as due from public.fin_installments i join public.fin_documents d on d.id = i.document_id where d.origin = 'venda'");
      summary.vencimentosDasVendas = dues.map((row) => row.due);
      // Régua no dia do vencimento, às 10h (o passo "vence hoje" manda e-mail): um lembrete por parcela.
      for (const due of new Set(dues.map((row) => row.due))) {
        if (new Date(`${due}T12:00:00Z`).getUTCDay() !== 0) await runFinanceWorker(page, company.key, "regua-cobranca", `${due}T10:00:00-03:00`, true);
      }
      const reminders = await dbSelect<{ n: string }>(page, company.key, "select count(*)::text as n from public.fin_dunning_messages");
      summary.lembretes = Number(reminders[0]!.n);
      if ([...new Set(dues.map((row) => row.due))].some((due) => new Date(`${due}T12:00:00Z`).getUTCDay() !== 0)) {
        expect(Number(summary.lembretes), "um lembrete por parcela das duas vendas").toBeGreaterThanOrEqual(2);
      } else {
        // Lote 19 (DeepSeek): a régua não manda no domingo; o pulo fica registrado no relatório, nunca em silêncio.
        test.info().annotations.push({ type: "NOT_TESTED", description: "lembrete do vendedor: todos os vencimentos das vendas caíram num domingo" });
      }
    });

    await test.step("preparo (dona): perfil \"Financeiro só da conta X\" aplicado ao Financeiro Restrito", async () => {
      await openRoute(page, "/dashboard/configuracoes/usuarios-e-perfis");
      await page.getByRole("button", { name: "Abrir Financeiro" }).click();
      await page.getByRole("button", { name: "Duplicar perfil" }).click();
      await page.getByLabel("Nome do perfil").fill("Financeiro só da conta X");
      await page.getByRole("radio", { name: "Só as contas bancárias escolhidas" }).click();
      await page.getByRole("checkbox", { name: "Conta bancária Conta X" }).check();
      await page.getByRole("button", { name: "Salvar perfil" }).click();
      await expect(page.getByRole("button", { name: "Abrir Financeiro só da conta X" })).toBeVisible();
      const person = `Perfil de ${company.users.restrito.name}`;
      await page.getByRole("combobox", { name: person }).selectOption({ label: "Financeiro só da conta X" });
      await page.getByRole("button", { name: `Aplicar perfil a ${company.users.restrito.name}` }).click();
      await expect(page.getByRole("combobox", { name: person })).toHaveValue(/.+/u);
    });

    await test.step("vendedor: só os seus (título, cobrança, lembrete) e sem Pagamentos em lote", async () => {
      const seller = await asUser(browser, company.users.vendedor, isMobile);
      const p = seller.page;
      await openRoute(p, "/dashboard/financeiro");
      await expect(p.getByRole("main")).toContainText(CLIENTE_UM);
      await expect(p.getByRole("main")).not.toContainText(CLIENTE_DOIS);
      await openRoute(p, "/dashboard/cobrancas");
      await expect(p.getByRole("main")).toContainText(CLIENTE_UM);
      await expect(p.getByRole("main")).not.toContainText(CLIENTE_DOIS);
      if (Number(summary.lembretes) > 0) {
        await openRoute(p, "/dashboard/financeiro");
        await p.getByRole("button", { name: /^Abrir .*Venda nº/u }).first().click();
        const reminders = p.getByRole("list", { name: /Mensagens da régua/u });
        await expect(reminders.first()).toBeVisible();
        await expect(p.getByRole("main").or(p.getByRole("dialog")).first()).not.toContainText(CLIENTE_DOIS);
      }
      await expect(p.getByRole("link", { name: "Pagamentos em lote" })).toHaveCount(0);
      await p.goto("/dashboard/pagamentos");
      await expect(p.getByText("Sem permissão para ver esta tela")).toBeVisible();
      await expect(p.getByRole("button", { name: "Novo lote" })).toHaveCount(0);
      await expect(p.getByRole("main")).not.toContainText("Lote nº");
      summary.vendedorPagamentos = (await p.getByRole("main").innerText()).slice(0, 300);
      others.push(...seller.blocked);
      otherErrors.push(...seller.errors);
      await seller.close();
    });

    await test.step("perfil restrito à Conta X: sem a Conta Y no saldo, na conciliação e no fluxo (visão parcial)", async () => {
      const restricted = await asUser(browser, company.users.restrito, isMobile);
      const p = restricted.page;
      await openRoute(p, "/dashboard/bancos");
      await expect(p.getByRole("region", { name: "Conta X" })).toBeVisible();
      await expect(p.getByRole("region", { name: "Conta Y" })).toHaveCount(0);
      await expect(p.getByText("Você vê só parte das contas")).toBeVisible();
      // Com o saldo ainda carregando, "não mostra o total" passaria sem provar nada.
      await expect(p.getByRole("main")).not.toContainText("Carregando o saldo");
      await expect(p.getByRole("main")).not.toContainText("R$ 1.100,00");
      await openRoute(p, "/dashboard/conciliacao");
      const accountOptions = p.getByLabel("Conta", { exact: true }).locator("option");
      // As contas chegam juntas, depois do título da tela: com a Conta X na lista, a ausência da Conta Y vale.
      await expect(accountOptions.filter({ hasText: "Conta X" }).first()).toBeAttached();
      const options = await accountOptions.allTextContents();
      summary.contasNaConciliacao = options;
      expect(options.some((option) => option.includes("Conta Y"))).toBe(false);
      expect(options.some((option) => option.includes("Conta X"))).toBe(true);
      await openRoute(p, "/dashboard/fluxo-e-dre");
      await expect(p.getByText("Você vê só parte da empresa")).toBeVisible();
      await expect(p.getByRole("main")).not.toContainText("Recebimento na conta Y J2");
      others.push(...restricted.blocked);
      otherErrors.push(...restricted.errors);
      await restricted.close();
    });

    await test.step("contador: vê fluxo e DRE e não lança", async () => {
      const accountant = await asUser(browser, company.users.contador, isMobile);
      const p = accountant.page;
      await openRoute(p, "/dashboard/fluxo-e-dre");
      await expect(p.getByRole("tabpanel", { name: "Fluxo de caixa" })).toBeVisible();
      await expect(p.getByText("Confere com os lançamentos").first()).toBeVisible();
      await p.getByRole("tab", { name: "DRE gerencial" }).click();
      await expect(p.getByRole("tabpanel", { name: "DRE gerencial" }).getByText("Confere com os lançamentos")).toBeVisible();
      await openRoute(p, "/dashboard/financeiro");
      await expect(p.getByRole("button", { name: "Conta a receber", exact: true })).toHaveCount(0);
      await expect(p.getByRole("button", { name: "Conta a pagar", exact: true })).toHaveCount(0);
      await expect(p.getByRole("button", { name: /^Marcar como pago/u })).toHaveCount(0);
      await openRoute(p, "/dashboard/bancos");
      await expect(p.getByRole("button", { name: "Nova conta" })).toHaveCount(0);
      others.push(...accountant.blocked);
      otherErrors.push(...accountant.errors);
      await accountant.close();
    });

    await test.step("conferência no banco: a cobrança e o lembrete da colega existem (o vendedor só não os vê)", async () => {
      const charges = await dbSelect<{ n: string }>(page, company.key, "select count(*)::text as n from public.fin_charges");
      expect(Number(charges[0]!.n)).toBe(2);
    });

    const trace = await stopTrace(context, testInfo, "acesso", company);
    const video = await page.video()?.path();
    expectCleanRun([...screenErrors, ...otherErrors], [...blocked, ...others]);
    await saveEvidence(testInfo, "acesso", [trace, ...(video ? [video] : [])], summary);
  });
});
