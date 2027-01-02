import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F2_ENABLED,
  F2_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  login,
  openRoute,
  runContractsWorker,
  saveEvidence,
  setIndexMonth,
  startTrace,
  stopTrace,
  watchScreenErrors,
} from "./helpers/f2-aceite";

/**
 * F2-J2 passo 2 — recorrência com o worker de verdade (`npm --prefix backend run worker:contratos --
 * --once`, rodado pela porta de controle da pilha com o relógio do processo adiantado) e o
 * `bcb-sgs-simulador` como fonte do IPCA.
 *
 * Contrato A: mensal, sem fim, todo dia 10, desde 10/12/2026, reajuste pelo IPCA em dezembro (o mês 13
 * é dezembro/2027). Contrato B: igual, desde 10/01/2027, reajuste em janeiro (mês 13 = janeiro/2028),
 * cujo índice acumulado termina em novembro/2027 — mês que o teste TIRA do simulador.
 *
 *   1. 10/12/2026, duas vezes: uma venda e um título da competência dezembro/2026 (a 2ª rodada não gera).
 *   2. 25/11/2027 (15 dias antes do mês 13 de A): gera as competências até novembro/2027 e o reajuste
 *      de A aparece "proposto" para dezembro/2027.
 *   3. 10/12/2027: o reajuste de A é aplicado (valor de cada cobrança muda).
 *   4. 10/01/2028: o reajuste de B fica "adiado" (índice de novembro/2027 não publicado no simulador).
 */
const CLIENTE = "Cliente Contrato J2";
const ITEM_PRICE = "100,00";

type Tick = { event?: string; generated?: number; proposed?: number; applied?: number; deferred?: number; failures?: number };

async function worker(page: Page, companyKey: string, now: string): Promise<Tick> {
  const result = await runContractsWorker(page, companyKey, now);
  expect(result.code, `worker em ${now}: ${result.tail.join(" | ").slice(0, 800)}`).toBe(0);
  const tick = result.ticks.find((line) => line.event === "contratos.tick") as Tick | undefined;
  expect(tick, `worker em ${now} sem linha de rodada`).toBeTruthy();
  return tick!;
}

async function createContract(page: Page, start: string, adjustmentMonth: string): Promise<{ id: string; number: string }> {
  await openRoute(page, "/dashboard/vendas/novo?novo=contrato");
  const form = page.getByRole("form", { name: "Nova venda recorrente" });
  await form.getByLabel("Cliente *", { exact: true }).fill("Cliente Contr");
  await form.getByRole("button", { name: new RegExp(CLIENTE, "u") }).first().click();
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel("Item 1", { exact: true }).fill("Mensalidade");
  await form.getByRole("button", { name: /Mensalidade J2/u }).first().click();
  await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue(ITEM_PRICE);
  await form.getByLabel("Frequência").selectOption("mensal");
  await form.getByLabel("Dia do vencimento").fill("10");
  await form.getByLabel("Início").fill(start);
  await form.getByText("Sem fim", { exact: true }).click();
  await form.getByLabel("Reajuste").selectOption("indice");
  await form.getByLabel("Índice").selectOption("ipca");
  await form.getByLabel("Mês do reajuste").selectOption({ label: adjustmentMonth });
  const activate = form.getByRole("checkbox", { name: /Ativar ao salvar/u });
  if (!(await activate.isChecked())) await activate.check();
  await form.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(page).toHaveURL(/contrato=/u);
  const id = new URL(page.url()).searchParams.get("contrato")!;
  const panel = page.getByRole("dialog", { name: /^Contrato nº \d+$/u });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Ativo");
  const title = await panel.getByRole("heading", { name: /^Contrato nº \d+$/u }).first().innerText();
  return { id, number: /nº (\d+)/u.exec(title)![1]! };
}

async function openContract(page: Page, id: string, number: string) {
  await openRoute(page, `/dashboard/vendas?contrato=${id}`);
  const panel = page.getByRole("dialog", { name: `Contrato nº ${number}` });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Carregando o contrato…")).toHaveCount(0);
  return panel;
}

async function amountOf(panel: ReturnType<Page["getByRole"]>): Promise<string> {
  const line = await panel.getByText(/^Valor de cada cobrança:/u).innerText();
  return /R\$\s*[\d.]+,\d{2}/u.exec(line.replace(/\u00a0/gu, " "))![0]!;
}

test.describe("F2-J2 contrato recorrente com reajuste pelo IPCA", () => {
  test.skip(!F2_ENABLED, F2_SKIP_REASON);

  test("mensal sem fim: uma venda e um título por competência; reajuste proposto 15 dias antes, aplicado no mês 13 e adiado sem o índice", async ({ page, context }, testInfo) => {
    const company = companyFor("contrato", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const ticks: Record<string, Tick> = {};

    await test.step("cliente e item da mensalidade", async () => {
      await openRoute(page, "/dashboard/contatos?novo=1");
      const dialog = page.getByRole("dialog", { name: "Novo cliente" });
      await dialog.getByRole("textbox", { name: "Nome", exact: true }).fill(CLIENTE);
      await dialog.getByRole("textbox", { name: "Telefone" }).fill("11960000001");
      await dialog.getByRole("button", { name: "Salvar" }).click();
      await expect(dialog).toBeHidden();

      await openRoute(page, "/dashboard/produtos");
      await page.getByRole("button", { name: "Novo produto", exact: true }).click();
      const item = page.getByRole("dialog", { name: /^Novo (produto|serviço)$/u });
      await item.getByText("Serviço", { exact: true }).click();
      await item.getByLabel(/^Nome/u).first().fill("Mensalidade J2");
      await item.getByLabel(/^Código \(SKU\)/u).first().fill("MENS-J2");
      await item.getByLabel(/^Preço de venda/u).first().fill(ITEM_PRICE);
      await item.getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(item).toBeHidden();
    });

    // O índice de novembro/2027 "ainda não saiu": é o último mês do acumulado do reajuste de B.
    await setIndexMonth(page, 433, "2027-11", null);

    let contratoA = { id: "", number: "" };
    let contratoB = { id: "", number: "" };
    await test.step("dois contratos mensais sem fim, reajuste pelo IPCA (dezembro e janeiro)", async () => {
      contratoA = await createContract(page, "2026-12-10", "dezembro");
      contratoB = await createContract(page, "2027-01-10", "janeiro");
    });

    await test.step("10/12/2026, duas rodadas: uma venda e um título da competência", async () => {
      ticks.primeira = await worker(page, company.key, "2026-12-10T15:00:00.000Z");
      ticks.segunda = await worker(page, company.key, "2026-12-10T15:30:00.000Z");
      expect(ticks.primeira).toMatchObject({ generated: 1, failures: 0 });
      expect(ticks.segunda).toMatchObject({ generated: 0, failures: 0 });

      await openRoute(page, "/dashboard/vendas?aba=vendas");
      await expect(page.getByText(CLIENTE).filter({ visible: true })).toHaveCount(1);
      await openRoute(page, "/dashboard/financeiro");
      await page.getByRole("tab", { name: "A receber" }).click();
      // F3-J3: lista nova do Financeiro (F3-I1): um título "Venda nº N" (à vista, sem "· parcela 1/1").
      await expect(page.getByRole("button", { name: /^Abrir Venda nº \d+$/u }).filter({ visible: true })).toHaveCount(1);

      const panel = await openContract(page, contratoA.id, contratoA.number);
      await expect(panel).toContainText("1 cobrança(s) gerada(s)");
      await expect(panel).toContainText("Próxima cobrança: 10/01/2027");
    });

    let valorAntes = "";
    let valorProposto = "";
    await test.step("25/11/2027 (15 dias antes do mês 13): reajuste de A proposto", async () => {
      ticks.proposta = await worker(page, company.key, "2027-11-25T15:00:00.000Z");
      // A: janeiro a novembro/2027 (11) · B: janeiro a novembro/2027 (11).
      expect(ticks.proposta).toMatchObject({ generated: 22, proposed: 1, applied: 0, deferred: 0, failures: 0 });
      const panel = await openContract(page, contratoA.id, contratoA.number);
      await expect(panel).toContainText("12 cobrança(s) gerada(s)");
      const reajuste = panel.getByRole("region", { name: "Reajuste" });
      await expect(reajuste).toContainText("Reajuste proposto para dezembro de 2027");
      const proposta = (await reajuste.innerText()).replace(/\u00a0/gu, " ");
      const match = /(R\$ [\d.]+,\d{2}) → (R\$ [\d.]+,\d{2}) \(IPCA (-?[\d,]+) %\)/u.exec(proposta);
      expect(match, proposta).not.toBeNull();
      expect(match![1]).toBe(`R$ ${ITEM_PRICE}`);
      valorProposto = match![2]!;
      valorAntes = await amountOf(panel);
      expect(valorAntes).toBe(`R$ ${ITEM_PRICE}`);
    });

    await test.step("10/12/2027: reajuste de A aplicado no mês 13", async () => {
      ticks.aplicacao = await worker(page, company.key, "2027-12-10T15:00:00.000Z");
      expect(ticks.aplicacao).toMatchObject({ generated: 2, applied: 1, deferred: 0, failures: 0 });
      const panel = await openContract(page, contratoA.id, contratoA.number);
      await expect(panel).toContainText("13 cobrança(s) gerada(s)");
      await expect(panel.getByRole("region", { name: "Reajuste" })).toHaveCount(0);
      await expect.poll(() => amountOf(panel)).toBe(valorProposto);
      expect(valorProposto).not.toBe(valorAntes);
    });

    await test.step("10/01/2028: sem o índice de novembro/2027, o reajuste de B fica adiado", async () => {
      ticks.adiamento = await worker(page, company.key, "2028-01-10T15:00:00.000Z");
      expect(ticks.adiamento).toMatchObject({ generated: 2, applied: 0, deferred: 1, failures: 0 });
      const panel = await openContract(page, contratoB.id, contratoB.number);
      const reajuste = panel.getByRole("region", { name: "Reajuste" });
      await expect(reajuste).toContainText("Reajuste de janeiro de 2028 adiado");
      expect(await amountOf(panel)).toBe(`R$ ${ITEM_PRICE}`);
    });

    await setIndexMonth(page, 433, "2027-11", "0.40");
    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    const summary = { projeto: testInfo.project.name, contratos: [contratoA.number, contratoB.number], rodadas: ticks, errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] };
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "contrato-recorrente", [trace, ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
