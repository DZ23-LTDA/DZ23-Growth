import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, api, closePeople, dbNumber, expectTotal, newCompany, openPerson, openReport, reaisOf, record, rowWith, seed, setServerClock, shot,
} from "./helpers/f6-aceite";

/** J2-D20: os cartões de total têm o mesmo nome e a mesma escrita na Biblioteca, na visão salva, no construtor e no editor. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

/** Todos os cartões, já com o catálogo de métricas carregado: "Resultado R$ 1.000,00". */
async function cards(page: Page): Promise<string[]> {
  await expect(page.locator("main").getByText(/^(Carregando|Abrindo)/u)).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  return (await page.getByTestId("relatorio-totais").getByRole("group").allInnerTexts()).map((text) => text.replace(/\s+/gu, " ").trim());
}
async function saveView(page: Page, name: string) {
  await page.getByRole("button", { name: "Salvar visão" }).click();
  const panel = page.getByRole("dialog", { name: "Salvar visão" });
  await panel.getByLabel("Nome da visão").fill(name);
  await panel.getByRole("button", { name: "Salvar visão" }).click();
  await expect(panel).toBeHidden();
}
async function openView(page: Page, name: string) {
  await page.goto(`${REPORTS}?aba=visoes-salvas`);
  await page.getByRole("button", { name: `Abrir ${name}`, exact: true }).click();
  await expect(page.getByRole("region", { name, exact: true })).toBeVisible();
  await expect(page.getByTestId("relatorio-meta")).toBeVisible();
}

test("J2-D20: visão salva da DRE mostra nome em português e dinheiro em reais, para a dona e para quem não vê o cadastro de produtos", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d20-dre", info, ["financeiro"]);
  await seed(probe, company, "principal");
  const [dono, financeiro] = [await openPerson(browser, info, company, "dono"), await openPerson(browser, info, company, "financeiro")];
  const sum = (direction: string) => dbNumber(probe, company, "SELECT sum(total_cents)::text AS n FROM public.fin_documents WHERE direction = $1 AND competence_date BETWEEN '2026-11-01' AND '2026-11-30'", [direction]);
  const [revenue, expense] = [await sum("receber"), await sum("pagar")];
  expect({ revenue, expense }).toEqual({ revenue: 120_000, expense: 20_000 });
  const name = "DRE de novembro SINTETICO";
  await openReport(dono.page, "dre_gerencial", "DRE gerencial");
  const library = await cards(dono.page);
  await saveView(dono.page, name);
  await dono.page.goto(`${REPORTS}?aba=visoes-salvas`);
  await dono.page.getByRole("button", { name: `Compartilhar com a empresa: ${name}` }).click();
  await dono.page.getByRole("dialog", { name: "Compartilhar com a empresa" }).getByRole("button", { name: "Compartilhar com a empresa" }).click();
  await expect(rowWith(dono.page, "Visões salvas", name)).toContainText("Da empresa");
  const seen: Record<string, string[]> = { biblioteca: library };
  for (const person of [dono, financeiro]) await test.step(person.key, async () => {
    await openView(person.page, name);
    const view = seen[person.key] = await cards(person.page);
    await shot(person, info, `visao-dre-${person.key}`);
    record(info, "visao-dre", seen);
    expect.soft(view.join(" | "), person.key).toContain(reaisOf(revenue).replace(/\s/gu, " "));
    expect.soft(view.join(" | "), person.key).toContain(reaisOf(revenue - expense).replace(/\s/gu, " "));
    expect.soft(view, person.key).toEqual(library);
  });
  // Também é a prova de que quem não vê o cadastro de produtos abriu a visão sem nenhum pedido recusado.
  await closePeople([dono, financeiro], info, company);
});

test("J2-D20: todo relatório da biblioteca mostra na visão salva os mesmos cartões", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d20-todos", info);
  await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  const { items } = (await api<{ items: Array<{ key: string; title: string }> }>(page, "GET", "/api/reports/library")).data;
  expect(items.length).toBeGreaterThan(10);
  const seen: Record<string, { biblioteca: string[]; visao: string[] }> = {};
  for (const item of items) await test.step(item.title, async () => {
    const name = `Visão ${item.key} SINTETICO`;
    await openReport(page, item.key, item.title);
    const biblioteca = await cards(page);
    await saveView(page, name);
    await openView(page, name);
    const visao = await cards(page);
    seen[item.key] = { biblioteca, visao };
    // Nome interno (com sublinhado ou letra maiúscula no meio da palavra) não é texto para a pessoa.
    for (const text of [...biblioteca, ...visao]) expect.soft(text, item.key).not.toMatch(/[a-z]_[a-z]|[a-z][A-Z]/u);
    expect.soft(visao, item.key).toEqual(biblioteca);
  });
  record(info, "cartoes-da-visao", seen);
  await closePeople([dono], info, company);
});

test("J2-D20: construtor e editor mostram o total em dinheiro com nome e R$", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d20-editor", info);
  await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  const [name, label, value] = ["Faturamento por produto SINTETICO", "Faturamento após descontos", reaisOf(62_000)];
  await page.goto(`${REPORTS}?aba=meus-relatorios`);
  await page.getByRole("button", { name: "Novo relatório", exact: true }).click();
  await page.getByLabel("Nome do relatório").fill(name);
  await page.getByRole("radio", { name: /^Vendas por item/u }).check();
  await page.getByRole("group", { name: /^Agrupar por/u }).getByRole("checkbox", { name: "Produto", exact: true }).check();
  await page.getByRole("group", { name: /^Medidas/u }).getByRole("checkbox", { name: label, exact: true }).check();
  await page.getByRole("button", { name: "Pré-visualizar" }).click();
  await expectTotal(page, label, value);
  await page.getByRole("button", { name: "Salvar relatório" }).click();
  await page.getByRole("button", { name: `Abrir ${name}`, exact: true }).click();
  await expectTotal(page, label, value);
  await page.goto(`${REPORTS}?aba=meus-relatorios`);
  await page.getByRole("button", { name: `Editar ${name}`, exact: true }).click();
  await page.getByRole("button", { name: "Pré-visualizar" }).click();
  await expectTotal(page, label, value);
  await shot(dono, info, "editor-total-em-dinheiro");
  await closePeople([dono], info, company);
});
