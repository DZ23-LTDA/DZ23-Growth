import { expect } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, api, assignProfile, closePeople, dbNumber, dbSelect, expectTotal, grid, newCompany, openPerson, openReport, plain, reaisOf,
  record, rowWith, seed, setServerClock, shot,
} from "./helpers/f6-aceite";

/** F6-J2, passo 2 — "Customizados respeitam permissão e filtros": o mesmo relatório compartilhado mostra a cada pessoa só o dela. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

const PARTIAL = "Parte dos dados não aparece pelo seu acesso.";

test("passo 2: relatório personalizado e visão compartilhados mostram a cada pessoa só o que ela pode ver", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-constr", info, ["ana", "parcial", "conferente"]);
  const ids = await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "ana", "Vendedora com relatórios", [
    { resource: "reports", actions: ["view"] }, { resource: "sales", actions: ["view"], ownOnly: true }, { resource: "customers", actions: ["view"] }, { resource: "products", actions: ["view"] }]);
  await assignProfile(dono, company, "parcial", "Financeiro do CC1", [{ resource: "reports", actions: ["view"] }, { resource: "finance_receivables", actions: ["view"] }, { resource: "finance_payables", actions: ["view"] }, { resource: "bank_accounts", actions: ["view"] }], [ids.cc1]);
  await assignProfile(dono, company, "conferente", "Conferente", [{ resource: "reports", actions: ["view"] }, { resource: "inventory", actions: ["view", "edit"] }]);
  const { page } = dono;
  const name = "Vendas por produto SINTETICO";

  await test.step("dono monta, confere a prévia, salva e compartilha com confirmação", async () => {
    await page.goto(`${REPORTS}?aba=meus-relatorios`);
    await page.getByRole("button", { name: "Novo relatório", exact: true }).click();
    await page.getByLabel("Nome do relatório").fill(name);
    await page.getByRole("radio", { name: /^Vendas por item/u }).check();
    await page.getByRole("group", { name: /^Agrupar por/u }).getByRole("checkbox", { name: "Produto", exact: true }).check();
    await page.getByRole("group", { name: /^Medidas/u }).getByRole("checkbox", { name: "Faturamento após descontos", exact: true }).check();
    await page.getByRole("button", { name: "Pré-visualizar" }).click();
    const preview = page.getByRole("region", { name: "Prévia" });
    await expect(preview.getByTestId("relatorio-totais")).toContainText(reaisOf(62_000).replace(/\s/gu, "\u00a0"));
    await shot(dono, info, "construtor-previa", true);
    await page.getByRole("button", { name: "Salvar relatório" }).click();
    await expect(rowWith(page, "Relatórios personalizados", name)).toContainText("Privado");
    await page.getByRole("button", { name: `Compartilhar com a empresa: ${name}` }).click();
    const dialog = page.getByRole("dialog", { name: "Compartilhar com a empresa" });
    await expect(dialog).toContainText("Nada é compartilhado antes disso.");
    await expect(dialog).toContainText(name);
    await shot(dono, info, "compartilhar-confirmacao");
    await dialog.getByRole("button", { name: "Compartilhar com a empresa" }).click();
    await expect(rowWith(page, "Relatórios personalizados", name)).toContainText("Da empresa");
    await page.getByRole("button", { name: `Abrir ${name}` }).click();
    // Parafuso 2 × 150,00 + caixa 120,00 = 420,00; "=Porca" 200,00. Fonte: itens das vendas confirmadas do mês e do caixa.
    await expect(rowWith(page, name, "Parafuso SINTETICO")).toContainText(/R\$\s420,00/u);
    await expect(rowWith(page, name, "=Porca")).toContainText(/R\$\s200,00/u);
    await expect(page.getByText(PARTIAL)).toHaveCount(0);
    await shot(dono, info, "construtor-dono");
    expect(await dbNumber(probe, company, "SELECT count(*)::text AS n FROM public.audit_trail WHERE action LIKE 'reports.definition%shared'")).toBe(1);
  });

  const viewName = "Vendas do mês SINTETICO";
  await test.step("dono salva e compartilha uma visão da biblioteca", async () => {
    await openReport(page, "vendas", "Vendas por canal");
    await page.getByLabel("Comparar com").selectOption({ label: "Período anterior" });
    await expect(page.getByTestId("relatorio-meta")).toContainText("comparado com");
    await page.getByRole("button", { name: "Salvar visão" }).click();
    const panel = page.getByRole("dialog", { name: "Salvar visão" });
    await panel.getByLabel("Nome da visão").fill(viewName);
    await panel.getByRole("button", { name: "Salvar visão" }).click();
    await expect(panel).toBeHidden();
    await page.goto(`${REPORTS}?aba=visoes-salvas`);
    await page.getByRole("button", { name: `Compartilhar com a empresa: ${viewName}` }).click();
    await page.getByRole("dialog", { name: "Compartilhar com a empresa" }).getByRole("button", { name: "Compartilhar com a empresa" }).click();
    await expect(rowWith(page, "Visões salvas", viewName)).toContainText("Da empresa");
  });

  const ana = await openPerson(browser, info, company, "ana");
  await test.step("Ana abre os mesmos relatório e visão e vê só as vendas dela (R$ 500,00)", async () => {
    const hers = await dbNumber(probe, company, `SELECT round(sum(total) * 100)::bigint::text AS n FROM public.sales_documents
      WHERE owner_id = $1 AND kind = 'venda' AND status = 'confirmada' AND origin <> 'pdv' AND issue_date BETWEEN '2026-12-01' AND '2026-12-21'`, [company.users.ana!.id]);
    expect(hers).toBe(50_000);
    await ana.page.goto(`${REPORTS}?aba=meus-relatorios`);
    // Sem permissão de criar e de compartilhar: os botões não existem para ela.
    await expect(ana.page.getByRole("button", { name: `Abrir ${name}` })).toBeVisible();
    await expect(ana.page.getByRole("button", { name: "Novo relatório", exact: true })).toHaveCount(0);
    await expect(ana.page.getByRole("button", { name: /^(Editar|Arquivar|Compartilhar)/u })).toHaveCount(0);
    await ana.page.getByRole("button", { name: `Abrir ${name}` }).click();
    await expect(ana.page.getByText(PARTIAL)).toBeVisible();
    await expect(ana.page.getByTestId("relatorio-totais")).toContainText(reaisOf(hers).replace(/\s/gu, "\u00a0"));
    await expect(ana.page.locator("main")).not.toContainText(/620,00|420,00/u);
    await shot(ana, info, "construtor-ana", true);
    await ana.page.goto(`${REPORTS}?aba=visoes-salvas`);
    await ana.page.getByRole("button", { name: `Abrir ${viewName}` }).click();
    await expect(ana.page.getByRole("status", { name: "Visão compartilhada" })).toBeVisible();
    await expectTotal(ana.page, "Faturamento", reaisOf(hers));
    await expect(ana.page.locator("main")).not.toContainText(/620,00/u);
  });

  const parcial = await openPerson(browser, info, company, "parcial");
  await test.step("financeiro com só o CC1 vê a DRE parcial", async () => {
    // Novembro, só CC1: 300,00 + 150,00 de receita (R1 e C1); o total da empresa é 1.200,00.
    const own = await dbNumber(probe, company, `SELECT sum(a.amount_cents)::text AS n FROM public.fin_allocations a JOIN public.fin_documents d ON d.id = a.document_id
      WHERE d.direction = 'receber' AND a.cost_center_id = $1 AND d.competence_date BETWEEN '2026-11-01' AND '2026-11-30'`, [ids.cc1]);
    expect(own).toBe(45_000);
    await openReport(parcial.page, "dre_gerencial", "DRE gerencial");
    await expect(parcial.page.getByText(PARTIAL)).toBeVisible();
    await expect(parcial.page.getByTestId("relatorio-totais")).toContainText(reaisOf(own).replace(/\s/gu, "\u00a0"));
    await expect(parcial.page.locator("main")).not.toContainText(/1\.200,00/u);
    await shot(parcial, info, "dre-parcial");
  });

  const conferente = await openPerson(browser, info, company, "conferente");
  await test.step("quem não é da unidade U1 não vê o depósito dela", async () => {
    await openReport(conferente.page, "estoque", "Posição de estoque");
    await expect(rowWith(conferente.page, "Posição de estoque", "Produto P SINTETICO")).toHaveCount(1);
    await expect(conferente.page.locator("main")).not.toContainText(/U1/u);
    await expect(conferente.page.getByText(PARTIAL)).toBeVisible();
    // Quem edita estoque vê custo (R-F5-08): 637,00 da empresa menos os 50,00 da U1.
    const visible = await dbNumber(probe, company, "SELECT sum(value_cents)::text AS n FROM public.inventory_stock_movements WHERE location_id <> $1", [ids.depositoU1]);
    expect(visible).toBe(58_700);
    await expectTotal(conferente.page, "Valor do estoque", reaisOf(visible));
    await shot(conferente, info, "estoque-sem-u1");
  });
  await test.step("o que cada um viu também vale na API (a tela não é a única trava)", async () => {
    const [definition] = await dbSelect<{ id: string }>(probe, company, "SELECT id FROM public.report_definitions WHERE name = $1", [name]);
    const run = await api<{ report: { totals: Record<string, number>; partial: boolean } }>(ana.page, "GET", `/api/reports/definitions/${definition!.id}/run`);
    expect(run.status, JSON.stringify(run.error)).toBe(200);
    expect(run.data.report.partial).toBe(true);
    expect(Object.values(run.data.report.totals)).toContain(50_000);
    record(info, "construtor", { ana: run.data.report.totals, tabela: await grid(conferente.page, "Posição de estoque").rows.count(), estoque: await plain(conferente.page.locator("main")) });
  });
  await closePeople([dono, ana, parcial, conferente], info, company);
});
