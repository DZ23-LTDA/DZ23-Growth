import { expect, type Browser, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F3_ENABLED,
  F3_SKIP_REASON,
  blockExternalNetwork,
  companyFor,
  control,
  createBankAccount,
  createSimpleTitle,
  dbSelect,
  expectCleanRun,
  isoDay,
  login,
  openRoute,
  saveEvidence,
  selectByText,
  startTrace,
  stopTrace,
  watchScreenErrors,
  type F3User,
} from "./helpers/f3-aceite";

/**
 * F3-J2 passo 4 — lote com alçada e DDA, tudo local e de verdade (parceiro de pagamento simulado).
 *
 * Duas contas a pagar (R$ 5.000,00 e R$ 3.000,00) com linha digitável válida (gerada pelo simulador do parceiro
 * para o valor e o vencimento de cada uma) num lote de R$ 8.000,00 → a alçada padrão pede 2 aprovações; o
 * financeiro que montou NÃO consegue aprovar ("outra pessoa precisa aprovar"); a dona aprova; a segunda aprovadora
 * aprova; "Pagar agora" → itens agendados no banco; o simulador executa um e falha o outro → um título pago, o outro
 * com o motivo. DDA com 2 boletos sintéticos contra a empresa → lançar um como conta a pagar, ignorar o outro.
 */
const FORNECEDOR_A = "Aluguel do galpão J2";
const FORNECEDOR_B = "Manutenção das máquinas J2";

async function asUser(browser: Browser, user: F3User, isMobile: boolean): Promise<{ page: Page; close: () => Promise<void>; blocked: string[]; errors: string[] }> {
  const context = await browser.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block", viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
  const blocked = await blockExternalNetwork(context);
  const page = await context.newPage();
  const errors = await watchScreenErrors(page);
  await login(page, user);
  return { page, blocked, errors, close: () => context.close() };
}

async function openBatch(page: Page) {
  await openRoute(page, "/dashboard/pagamentos");
  await page.getByRole("button", { name: /lote nº 1\b/iu }).first().click();
  const panel = page.getByRole("dialog", { name: /Lote nº 1\b/u });
  await expect(panel).toBeVisible();
  return panel;
}

async function approve(page: Page) {
  const panel = await openBatch(page);
  await panel.getByRole("button", { name: "Aprovar" }).click();
  await page.getByRole("dialog", { name: "Aprovar este lote?" }).getByRole("button", { name: "Sim, aprovar" }).click();
  await expect(page.getByRole("dialog", { name: "Aprovar este lote?" })).toBeHidden();
  return panel;
}

test.describe("F3-J2 lote com alçada e DDA", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("lote de R$ 8.000,00: quem montou não aprova, dona e aprovadora aprovam, pagar agora, um pago e um com falha; DDA lançar e ignorar", async ({ page, context, browser, isMobile }, testInfo) => {
    const company = companyFor("lote", testInfo);
    const today = isoDay(0);
    const due = isoDay(5);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.financeiro);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = { hoje: today, vencimento: due };
    const others: string[] = [];
    const otherErrors: string[] = [];

    await test.step("preparo (financeiro): conta de saída e duas contas a pagar", async () => {
      await createBankAccount(page, { name: "Banco Simulado", openingBalance: "20.000,00", openingDate: `${today.slice(0, 7)}-01`, main: true });
      await createSimpleTitle(page, { direction: "pagar", description: FORNECEDOR_A, amount: "5.000,00", dueDate: due, category: "Aluguel", account: "Banco Simulado" });
      await createSimpleTitle(page, { direction: "pagar", description: FORNECEDOR_B, amount: "3.000,00", dueDate: due, category: "Fornecedores e insumos", account: "Banco Simulado" });
    });

    await test.step("financeiro monta o lote de R$ 8.000,00 com as linhas digitáveis e envia para aprovação", async () => {
      await openRoute(page, "/dashboard/pagamentos");
      await page.getByRole("button", { name: "Novo lote" }).click();
      const form = page.getByRole("dialog").filter({ has: page.getByRole("region", { name: "Adicionar contas a pagar" }) });
      await selectByText(form.getByLabel("Conta de saída"), "Banco Simulado");
      await form.getByLabel("Data do pagamento").fill(today);
      for (const [description, cents] of [[FORNECEDOR_A, 500_000], [FORNECEDOR_B, 300_000]] as const) {
        await form.getByRole("button", { name: `Adicionar ${description}` }).click();
        const { linha } = await control<{ linha: string }>(page, "/parceiro/linha", { amountCents: cents, dueDate: due });
        const line = form.getByRole("group", { name: description });
        await line.getByLabel("Linha digitável do boleto").fill(linha);
      }
      await expect(form.getByRole("region", { name: "Total do lote" })).toContainText("R$ 8.000,00");
      await expect(form.getByRole("region", { name: "Total do lote" })).toContainText("2 aprovações");
      await form.getByRole("button", { name: "Salvar e enviar para aprovação" }).click();
      await expect(form).toBeHidden();
    });

    await test.step("quem montou não consegue aprovar", async () => {
      const panel = await openBatch(page);
      await expect(panel.getByRole("button", { name: "Aprovar" })).toBeDisabled();
      await expect(panel.getByText("Você montou ou alterou este lote, então outra pessoa precisa aprovar.")).toBeVisible();
      await expect(panel.getByText("Aprovações: 0 de 2")).toBeVisible();
    });

    await test.step("a dona aprova (1 de 2) e a aprovadora aprova (2 de 2)", async () => {
      const dona = await asUser(browser, company.users.dono, isMobile);
      const panelDona = await approve(dona.page);
      await expect(panelDona.getByText("Aprovações: 1 de 2")).toBeVisible();
      others.push(...dona.blocked);
      otherErrors.push(...dona.errors);
      await dona.close();
      const aprovadora = await asUser(browser, company.users.aprovador, isMobile);
      const panelAprov = await approve(aprovadora.page);
      await expect(panelAprov.getByText("Aprovações: 2 de 2")).toBeVisible();
      others.push(...aprovadora.blocked);
      otherErrors.push(...aprovadora.errors);
      await aprovadora.close();
    });

    await test.step("\"Pagar agora\": itens agendados no banco", async () => {
      const panel = await openBatch(page);
      await panel.getByRole("button", { name: "Pagar agora" }).click();
      const confirm = page.getByRole("dialog", { name: "Pagar agora?" });
      await confirm.getByRole("button", { name: /^Pagar R\$ 8\.000,00 agora$/u }).click();
      await expect(confirm).toBeHidden();
      await expect(panel.getByText("Agendado no banco")).toHaveCount(2);
    });

    await test.step("o simulador executa um e falha o outro: um título pago, o outro com o motivo", async () => {
      const items = await dbSelect<{ amount_cents: string; provider_payment_id: string }>(page, company.key,
        "select amount_cents::text, provider_payment_id from public.fin_payment_batch_items where active order by line");
      summary.itens = items.length;
      const paid = items.find((item) => item.amount_cents === "500000")!;
      const failed = items.find((item) => item.amount_cents === "300000")!;
      await control(page, "/parceiro/executar", { id: paid.provider_payment_id.replace(/^(bill|transfer):/u, "") });
      await control(page, "/parceiro/falhar", { id: failed.provider_payment_id.replace(/^(bill|transfer):/u, "") });
      const statusOf = async (description: string) => (await dbSelect<{ status: string }>(page, company.key,
        "select i.status from public.fin_installments i join public.fin_documents d on d.id = i.document_id where d.description = $1", [description]))[0]?.status;
      await expect.poll(() => statusOf(FORNECEDOR_A), { timeout: 10_000 }).toBe("paga");
      expect(await statusOf(FORNECEDOR_B)).toBe("aberta");
      const panel = await openBatch(page);
      const list = panel.getByRole("list", { name: "Itens do lote" });
      await expect(list.getByRole("listitem").filter({ hasText: "R$ 5.000,00" })).toContainText("Pago");
      const failedItem = list.getByRole("listitem").filter({ hasText: "R$ 3.000,00" });
      await expect(failedItem).not.toContainText("Agendado no banco");
      summary.itemComFalha = await failedItem.innerText();
      expect((await dbSelect<{ failure_reason: string | null }>(page, company.key,
        "select failure_reason from public.fin_payment_batch_items where provider_payment_id = $1", [failed.provider_payment_id]))[0]?.failure_reason).toBeTruthy();
    });

    await test.step("DDA: 2 boletos sintéticos contra a empresa → lançar um, ignorar o outro", async () => {
      const created = await control<{ boletos: Array<{ beneficiaryName?: string }> }>(page, "/parceiro/dda", { cnpj: "11222333000181", quantity: 2, since: today });
      summary.dda = created.boletos.length;
      await openRoute(page, "/dashboard/pagamentos");
      await page.getByRole("tab", { name: "Boletos contra a empresa (DDA)" }).click();
      const tab = page.getByRole("tabpanel", { name: "Boletos contra a empresa (DDA)" });
      await tab.getByRole("button", { name: "Sincronizar agora" }).click();
      // O DDA do simulador do parceiro não separa por empresa (os boletos da outra rodada também aparecem): o teste
      // age nos dois boletos que ele mesmo criou, pelo nome do beneficiário.
      const [first, second] = created.boletos.map((boleto) => String(boleto.beneficiaryName));
      await expect(tab.getByRole("button", { name: `Lançar o boleto de ${first}` }).first()).toBeVisible();
      await expect(tab.getByRole("button", { name: `Lançar o boleto de ${second}` }).first()).toBeVisible();
      await tab.getByRole("button", { name: `Lançar o boleto de ${first}` }).first().click();
      const dialog = page.getByRole("dialog", { name: "Lançar como conta a pagar" });
      await selectByText(dialog.getByLabel("Categoria"), "Fornecedores e insumos");
      await dialog.getByRole("button", { name: "Lançar conta a pagar" }).click();
      await expect(dialog).toBeHidden();
      await tab.getByRole("button", { name: `Ignorar o boleto de ${second}` }).first().click();
      const ignore = page.getByRole("dialog", { name: "Ignorar este boleto" });
      await ignore.getByRole("textbox").fill("Boleto de cobrança indevida (teste J2)");
      await ignore.getByRole("button", { name: "Ignorar boleto" }).click();
      await expect(ignore).toBeHidden();
      const rows = await dbSelect<{ status: string; name: string }>(page, company.key,
        "select status, beneficiary_name as name from public.fin_dda_boletos where beneficiary_name = any($1::text[]) order by beneficiary_name", [[first, second]]);
      summary.ddaSituacoes = rows;
      const byName = Object.fromEntries(rows.map((row) => [row.name, row.status]));
      expect(byName).toEqual({ [first!]: "lancado", [second!]: "ignorado" });
    });

    const trace = await stopTrace(context, testInfo, "lote-alcada", company);
    const video = await page.video()?.path();
    expectCleanRun([...screenErrors, ...otherErrors], [...blocked, ...others]);
    await saveEvidence(testInfo, "lote-alcada", [trace, ...(video ? [video] : [])], summary);
  });
});
