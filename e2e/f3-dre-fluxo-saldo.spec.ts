import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F3_ENABLED,
  F3_SKIP_REASON,
  blockExternalNetwork,
  brDate,
  companyFor,
  expectCleanRun,
  isoDay,
  login,
  openRoute,
  saveEvidence,
  selectByText,
  startTrace,
  stopTrace,
  watchScreenErrors,
} from "./helpers/f3-aceite";
import { planDreMonth, type PlanoDoMes } from "./helpers/f3-vencimento";

/**
 * F3-J2 passo 1 — "DRE, fluxo e saldo batem com os lançamentos", tudo local e de verdade.
 *
 * A dona cadastra a conta "Banco Simulado" com saldo inicial R$ 1.000,00 (conta principal); lança a receita de
 * R$ 1.200,00 (Prestação de serviços, centro Comercial) em 3 parcelas de R$ 400,00 e a despesa de R$ 350,00
 * (Aluguel, rateio 60/40 Comercial/Operações) já paga; marca a 1ª parcela como paga 2 dias depois do vencimento:
 * R$ 400,00 + multa 2 % (R$ 8,00) + juros 1 % ao mês por 2 dias (R$ 0,27) = R$ 408,27, conferidos na tela antes de
 * confirmar. Confere: saldo R$ 1.058,27 em Contas bancárias e no Início; fluxo do mês com realizado +R$ 408,27 /
 * −R$ 350,00 e previsto +R$ 800,00; DRE por competência com lucro R$ 858,27 e por caixa R$ 58,27; o selo
 * "Confere com os lançamentos" nos três; desfazer o pagamento (com motivo) volta o saldo para R$ 650,00 e o DRE
 * por caixa para −R$ 350,00; refazer o pagamento volta tudo.
 *
 * Relógio: o do navegador e o do servidor são o real; as datas são relativas a hoje e vêm de planDreMonth (helpers/f3-vencimento.ts):
 * o 1º vencimento é o dia ÚTIL bancário mais recente de hoje − 2 dias para trás (a regra de produto só conta atraso depois do
 * próximo dia útil: vencimento em sábado, domingo ou feriado não ficava atrasado e a tela não dizia "Atrasada há 2 dias"), a baixa é
 * lançada 2 dias corridos depois dele e as parcelas seguintes vencem a cada N dias, depois de hoje e dentro do mês. Vale em qualquer dia
 * da semana (prova: src/test/e2e-f3-vencimento.test.ts). Quando não há como deixar as três parcelas no mês (começo e fim de mês), o
 * spec se declara pulado, com o motivo, em vez de passar por acaso.
 */
const DESCRICAO_RECEITA = "Serviço de consultoria J2";
const DESCRICAO_DESPESA = "Aluguel da sala J2";

async function setupCostCenters(page: Page) {
  await openRoute(page, "/dashboard/configuracoes/financeiro");
  await page.getByRole("tab", { name: "Centros de custo" }).click();
  for (const name of ["Comercial", "Operações"]) {
    await page.getByRole("button", { name: "Novo centro de custo" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Nome", { exact: true }).fill(name);
    await dialog.getByRole("button", { name: "Salvar" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("tabpanel").getByText(name, { exact: true }).first()).toBeVisible();
  }
}

async function createBankAccount(page: Page, firstOfMonth: string) {
  await openRoute(page, "/dashboard/bancos");
  await page.getByRole("button", { name: "Nova conta" }).click();
  const panel = page.getByRole("dialog", { name: "Nova conta" });
  await panel.getByLabel("Nome da conta").fill("Banco Simulado");
  await panel.getByLabel("Saldo inicial").fill("1.000,00");
  await panel.getByLabel("Data de abertura").fill(firstOfMonth);
  await panel.getByLabel("Conta principal").check();
  await panel.getByRole("button", { name: "Salvar conta" }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole("region", { name: "Banco Simulado" })).toContainText("R$ 1.000,00");
}

async function openTitle(page: Page, description: string) {
  await openRoute(page, "/dashboard/financeiro");
  await page.getByRole("button", { name: new RegExp(`^Abrir .*${description}`, "u") }).first().click();
}

async function settleFirst(page: Page, plan: PlanoDoMes) {
  await page.getByRole("button", { name: "Marcar como pago parcela 1" }).click();
  const dialog = page.getByRole("dialog", { name: "Marcar como pago" });
  await expect(dialog).toContainText(`vence em ${brDate(plan.firstDue)}`);
  await dialog.getByLabel("Pago em").fill(plan.payDate);
  await selectByText(dialog.getByLabel("Conta do pagamento"), "Banco Simulado");
  await expect(dialog.getByText("Atrasada há 2 dias.")).toBeVisible();
  await expect(dialog.getByLabel("Multa (R$)")).toHaveValue("8,00");
  await expect(dialog.getByLabel("Juros (R$)")).toHaveValue("0,27");
  await expect(dialog.getByText("Total a pagar: R$ 408,27")).toBeVisible();
  await dialog.getByRole("button", { name: "Marcar como pago" }).click();
  await expect(dialog).toBeHidden();
}

/** Fluxo de caixa só do mês: os valores da linha do mês, por coluna, e o selo de conferência. */
async function cashFlowMonth(page: Page, month: string): Promise<Record<string, string>> {
  await openRoute(page, "/dashboard/fluxo-e-dre");
  const panel = page.getByRole("tabpanel", { name: "Fluxo de caixa" });
  await panel.getByRole("textbox", { name: "De", exact: true }).fill(month);
  await panel.getByRole("textbox", { name: "Até", exact: true }).fill(month);
  await expect(panel.getByText("Confere com os lançamentos")).toBeVisible();
  const table = panel.locator("table");
  const headers = (await table.locator("thead th").allInnerTexts()).map((text) => text.trim());
  const cells = (await table.locator("tbody tr").first().locator("th, td").allInnerTexts()).map((text) => text.replace(/\u00a0/gu, " ").trim());
  return Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ""]));
}

/** DRE do mês na base pedida: o resultado do período (último quadro do resumo) e o selo de conferência. */
async function dreResult(page: Page, month: string, basis: "Competência" | "Caixa"): Promise<string> {
  await openRoute(page, "/dashboard/fluxo-e-dre");
  await page.getByRole("tab", { name: "DRE gerencial" }).click();
  const panel = page.getByRole("tabpanel", { name: "DRE gerencial" });
  await panel.getByRole("textbox", { name: "De", exact: true }).fill(month);
  await panel.getByRole("textbox", { name: "Até", exact: true }).fill(month);
  await panel.getByRole("group", { name: "Base do DRE" }).getByRole("button", { name: basis }).click();
  await expect(panel.getByRole("group", { name: "Base do DRE" }).getByRole("button", { name: basis })).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByText("Confere com os lançamentos")).toBeVisible();
  const cards = panel.getByRole("region", { name: "Resumo do DRE" }).locator(":scope > div");
  const text = (await cards.last().innerText()).replace(/\u00a0/gu, " ");
  const value = /[-−]?\s?R\$\s?[\d.]+,\d{2}/u.exec(text)?.[0] ?? text;
  return value.replace(/\s(?=R\$)/u, "").replace(/R\$(?=\d)/u, "R$ ");
}

async function bankBalance(page: Page) {
  await openRoute(page, "/dashboard/bancos");
  return page.getByRole("region", { name: "Banco Simulado" });
}

test.describe("F3-J2 DRE, fluxo e saldo batem com os lançamentos", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("conta, receita em 3 parcelas, despesa rateada paga, baixa com encargos, saldo/fluxo/DRE, desfazer e refazer", async ({ page, context }, testInfo) => {
    const plan = planDreMonth(isoDay(0));
    test.skip(!plan.ok, `hoje (${plan.hoje}): ${plan.motivo}`);
    const company = companyFor("dre", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = { hoje: plan.hoje, primeiroVencimento: plan.firstDue, baixaEm: plan.payDate, intervaloDias: plan.gap };

    await test.step("centros de custo Comercial e Operações", async () => {
      await setupCostCenters(page);
    });

    await test.step('conta "Banco Simulado" com saldo inicial R$ 1.000,00', async () => {
      await createBankAccount(page, `${plan.month}-01`);
    });

    await test.step("receita de R$ 1.200,00 em 3 parcelas (Prestação de serviços, Comercial)", async () => {
      await openRoute(page, "/dashboard/financeiro");
      await page.getByRole("button", { name: "Conta a receber", exact: true }).click();
      const form = page.getByRole("form", { name: "Nova conta a receber" });
      await form.getByLabel("Descrição").fill(DESCRICAO_RECEITA);
      await form.getByLabel("Valor (R$)").fill("1.200,00");
      await form.getByLabel("Competência").fill(plan.hoje);
      await selectByText(form.getByLabel("Categoria", { exact: true }), "Prestação de serviços");
      await selectByText(form.getByLabel("Centro de custo", { exact: true }), "Comercial");
      await form.getByText("Parcelado", { exact: true }).click();
      await form.getByLabel("1º vencimento").fill(plan.firstDue);
      await form.getByLabel("Número de parcelas").fill("3");
      await form.getByLabel("Intervalo").selectOption({ label: "A cada N dias" });
      await form.getByLabel("Dias entre as parcelas").fill(String(plan.gap));
      await selectByText(form.getByLabel("Conta prevista"), "Banco Simulado");
      await page.getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(form).toBeHidden();
    });

    await test.step("despesa de R$ 350,00 (Aluguel, rateio 60/40 Comercial/Operações) já paga", async () => {
      await page.getByRole("button", { name: "Conta a pagar", exact: true }).click();
      const form = page.getByRole("form", { name: "Nova conta a pagar" });
      await form.getByLabel("Descrição").fill(DESCRICAO_DESPESA);
      await form.getByLabel("Valor (R$)").fill("350,00");
      await form.getByLabel("Competência").fill(plan.hoje);
      await form.getByText("Dividir entre categorias e centros").click();
      await form.getByText("Por %", { exact: true }).click();
      for (const [index, center, percent] of [[1, "Comercial", "60"], [2, "Operações", "40"]] as const) {
        await selectByText(form.getByLabel(`Categoria da linha ${index}`), "Aluguel");
        await selectByText(form.getByLabel(`Centro de custo da linha ${index}`), center);
        await form.getByLabel(`Percentual da linha ${index}`).fill(percent);
      }
      await expect(form.getByText("O rateio fecha em R$ 350,00.")).toBeVisible();
      await form.getByLabel("Vencimento").fill(plan.hoje);
      await form.getByText("Já está pago").click();
      await form.getByLabel("Pago em").fill(plan.hoje);
      await selectByText(form.getByLabel("Conta do pagamento"), "Banco Simulado");
      await page.getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(form).toBeHidden();
    });

    await test.step("1ª parcela paga 2 dias depois do vencimento: R$ 408,27 conferidos antes de confirmar", async () => {
      await openTitle(page, DESCRICAO_RECEITA);
      await settleFirst(page, plan);
    });

    await test.step("saldo R$ 1.058,27 em Contas bancárias e no Início", async () => {
      await expect(await bankBalance(page)).toContainText("R$ 1.058,27");
      await openRoute(page, "/dashboard");
      await expect(page.getByRole("main")).toContainText("R$ 1.058,27");
    });

    await test.step("fluxo do mês: realizado +R$ 408,27 / −R$ 350,00, previsto +R$ 800,00, com o selo", async () => {
      const row = await cashFlowMonth(page, plan.month);
      expect(row["Entradas realizadas"]).toBe("R$ 408,27");
      expect(row["Saídas realizadas"]).toBe("R$ 350,00");
      expect(row["Entradas previstas"]).toBe("R$ 800,00");
      summary.fluxo = row;
    });

    await test.step("DRE: lucro R$ 858,27 por competência e R$ 58,27 por caixa, com o selo", async () => {
      summary.dreCompetencia = await dreResult(page, plan.month, "Competência");
      expect(summary.dreCompetencia).toBe("R$ 858,27");
      summary.dreCaixa = await dreResult(page, plan.month, "Caixa");
      expect(summary.dreCaixa).toBe("R$ 58,27");
    });

    await test.step("desfazer o pagamento (com motivo): saldo R$ 650,00 e DRE por caixa −R$ 350,00", async () => {
      await openTitle(page, DESCRICAO_RECEITA);
      await page.getByRole("button", { name: "Desfazer pagamento" }).click();
      const dialog = page.getByRole("dialog", { name: "Desfazer pagamento" });
      await expect(dialog).toContainText("R$ 408,27");
      await dialog.getByLabel("Motivo").fill("Pagamento lançado na conta errada (teste J2)");
      await dialog.getByRole("button", { name: "Desfazer pagamento" }).click();
      await expect(dialog).toBeHidden();
      await expect(await bankBalance(page)).toContainText("R$ 650,00");
      summary.dreCaixaDepoisDeDesfazer = await dreResult(page, plan.month, "Caixa");
      expect(summary.dreCaixaDepoisDeDesfazer).toMatch(/^[-−]R\$ 350,00$/u);
    });

    await test.step("refazer o pagamento: saldo R$ 1.058,27 e DRE por caixa R$ 58,27 de novo", async () => {
      await openTitle(page, DESCRICAO_RECEITA);
      await settleFirst(page, plan);
      await expect(await bankBalance(page)).toContainText("R$ 1.058,27");
      expect(await dreResult(page, plan.month, "Caixa")).toBe("R$ 58,27");
      expect((await cashFlowMonth(page, plan.month))["Entradas realizadas"]).toBe("R$ 408,27");
    });

    const trace = await stopTrace(context, testInfo, "dre-fluxo-saldo", company);
    const video = await page.video()?.path();
    expectCleanRun(screenErrors, blocked);
    await saveEvidence(testInfo, "dre-fluxo-saldo", [trace, ...(video ? [video] : [])], summary);
  });
});
