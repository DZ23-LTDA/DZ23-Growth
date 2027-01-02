import { expect, test, type Page } from "@playwright/test";

import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, api, closePeople, dbNumber, dbSelect, expectOnlyPanelNotice, expectTotal, grid, newCompany, openPerson, openReport, openRoute, pdfText, plain, raw, reaisOf, reconciles, record,
  rowWith, runReportsWorker, seed, setServerClock, shot, totalCard,
} from "./helpers/f6-aceite";

/**
 * F6-J2, passos 1 e 5 — "Cada total reconcilia" e "Nenhum indicador inventado".
 *
 * Cada número da tela é comparado com uma conta feita AQUI, por SQL nas tabelas de origem (nunca com outro relatório), e as contas são
 * comparadas com o valor do plano (seção 5), escrito à mão. "Tela = banco" sozinho aceitaria os dois errados do mesmo jeito.
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

const DEC = ["2026-12-01", "2026-12-21"];
type LibraryResult = { totals: Record<string, number | null>; reconciliation: Array<{ label: string; reportCents: number; sourceCents: number; differenceCents: number }> };
/** A tela só diz "sem diferença"; os centavos da conferência vêm da mesma resposta que ela desenhou. */
async function openAndCapture(page: Page, key: string, title: string): Promise<LibraryResult> {
  // O corpo é lido assim que chega: depois de outra navegação o navegador já o descartou.
  const answer = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/reports/library/${key}` && response.ok())
    .then(async (response) => ((await response.json()) as { data: { report: LibraryResult } }).data.report);
  await openReport(page, key, title);
  return answer;
}
/** Aviso da FIX-W10: o total mudou entre a primeira página e a que está na tela. */
const listChanged = (page: Page) => page.getByRole("status", { name: "Lista mudou" });
const CHANGED = "A lista mudou desde que você abriu. Volte à primeira página para ver tudo.";
const differences = (result: LibraryResult) => result.reconciliation.map((line) => line.differenceCents);

test("passo 1: cada total da biblioteca bate com a fonte", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-total", info);
  const ids = await seed(probe, company, "principal");
  const db = (query: string, params: unknown[] = []) => dbNumber(probe, company, query, params);
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  const numbers: Record<string, unknown> = {};

  await test.step("Compras: R$ 400,00 líquidos", async () => {
    const received = await db("SELECT sum(total_cost_cents)::text AS n FROM public.purchase_receipts WHERE status = 'confirmado' AND (confirmed_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $1 AND $2", DEC);
    const returned = await db("SELECT sum(value_cents)::text AS n FROM public.purchase_returns WHERE status = 'confirmada' AND (confirmed_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $1 AND $2", DEC);
    const open = await db("SELECT sum(round((qty - received_qty) * unit_price_cents))::text AS n FROM public.purchase_order_lines");
    expect({ received, returned, open }).toEqual({ received: 50_000, returned: 10_000, open: 50_000 });
    const result = await openAndCapture(page, "compras", "Compras");
    await expectTotal(page, "Entradas de mercadoria", reaisOf(received));
    await expectTotal(page, "Devoluções de compra", reaisOf(returned));
    await expectTotal(page, "Entradas de mercadoria líquidas de devoluções", reaisOf(received - returned));
    await expectTotal(page, "Pedidos de compra em aberto", reaisOf(open));
    await expectTotal(page, "Valor dos pedidos de compra", reaisOf(100_000));
    await reconciles(page);
    expect(differences(result).every((value) => value === 0)).toBe(true);
    numbers.compras = { received, returned, open, conferencia: result.reconciliation };
    await shot(dono, info, "compras", true);
  });

  await test.step("CMV: R$ 33,00", async () => {
    const out = await db("SELECT (-sum(value_cents))::text AS n FROM public.inventory_stock_movements WHERE movement_type IN ('sale_output', 'pos_sale', 'service_order_consume') AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $1 AND $2", DEC);
    const back = await db("SELECT sum(value_cents)::text AS n FROM public.inventory_stock_movements WHERE movement_type = 'sale_reversal' AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $1 AND $2", DEC);
    expect({ out, back }).toEqual({ out: 8_800, back: 5_500 });
    const result = await openAndCapture(page, "cmv", "CMV — custo das mercadorias vendidas");
    await expectTotal(page, "CMV (custo das mercadorias vendidas)", reaisOf(out - back));
    await reconciles(page);
    expect(differences(result).every((value) => value === 0)).toBe(true);
    numbers.cmv = { out, back, conferencia: result.reconciliation };
    await shot(dono, info, "cmv");
  });

  await test.step("Vendas por canal: R$ 620,00, caixa R$ 120,00, comparação +55,00 % e a ficha da métrica", async () => {
    const direct = "SELECT round(sum(total) * 100)::bigint::text AS n FROM public.sales_documents WHERE kind = 'venda' AND status = 'confirmada' AND origin <> 'pdv' AND issue_date BETWEEN $1 AND $2";
    const sales = await db(direct, DEC);
    const pos = await db("SELECT sum(total_cents)::text AS n FROM public.pos_sales WHERE status = 'concluida' AND business_date BETWEEN $1 AND $2", DEC);
    const before = await db(direct, ["2026-11-10", "2026-11-30"]);
    expect({ sales, pos, before }).toEqual({ sales: 50_000, pos: 12_000, before: 40_000 });
    const result = await openAndCapture(page, "vendas", "Vendas por canal");
    await expectTotal(page, "Faturamento", reaisOf(sales + pos));
    await expectTotal(page, "Quantidade de vendas", "2");
    await expectTotal(page, "Ticket médio", reaisOf(31_000));
    await expect(rowWith(page, "Vendas por canal", "PDV (caixa)")).toContainText(/R\$\s120,00/u);
    await reconciles(page);
    expect(differences(result).every((value) => value === 0)).toBe(true);
    await page.getByLabel("Comparar com").selectOption({ label: "Período anterior" });
    await expect(page.getByTestId("relatorio-meta")).toContainText("comparado com 10/11/2026 a 30/11/2026");
    await expect(totalCard(page, "Faturamento").getByLabel(/Subiu \+55,00\s?% em relação ao período comparado/u)).toBeVisible();
    await shot(dono, info, "vendas-comparadas", true);
    await page.getByRole("button", { name: "Sobre esta métrica: Faturamento", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Sobre esta métrica" });
    for (const heading of ["De onde vem", "Como é calculada", "Período", "Atualização", "Limitações"]) await expect(sheet.getByText(heading, { exact: true })).toBeVisible();
    await shot(dono, info, "sobre-esta-metrica");
    await page.keyboard.press("Escape");
    numbers.vendas = { sales, pos, before, conferencia: result.reconciliation };
  });

  await test.step("Estoque: 17 unidades e R$ 187,00 do produto P; total igual ao razão", async () => {
    const units = await db("SELECT round(sum(quantity) * 1000)::bigint::text AS n FROM public.inventory_stock_movements WHERE product_id = $1", [ids.produtoP]);
    const value = await db("SELECT sum(value_cents)::text AS n FROM public.inventory_stock_movements WHERE product_id = $1", [ids.produtoP]);
    const total = await db("SELECT sum(value_cents)::text AS n FROM public.inventory_stock_movements");
    // P 18700 + Q 5000 + insumo comprado 40000: o plano só fala do produto P.
    expect({ units, value, total }).toEqual({ units: 17_000, value: 18_700, total: 63_700 });
    const result = await openAndCapture(page, "estoque", "Posição de estoque");
    const row = rowWith(page, "Posição de estoque", "Produto P SINTETICO");
    await expect(row).toContainText(/(?<!\d)17(?![\d.,])/u);
    await expect(row).toContainText(/R\$\s187,00/u);
    await expectTotal(page, "Valor do estoque", reaisOf(total));
    await reconciles(page);
    expect(differences(result).every((difference) => difference === 0)).toBe(true);
    numbers.estoque = { units, value, total, conferencia: result.reconciliation };
    await shot(dono, info, "estoque");
  });

  await test.step("Contratos: R$ 713,33 de receita recorrente", async () => {
    // Mensal 330,00 + trimestral 900,00 ÷ 3 + anual 1.000,00 ÷ 12 (8333), cada contrato arredondado sozinho; o encerrado em 30/11 não conta.
    const recurring = await db(`SELECT sum(round(i.quantity * i.unit_price * 100 / CASE c.billing_frequency WHEN 'mensal' THEN 1 WHEN 'trimestral' THEN 3 WHEN 'anual' THEN 12 END))::text AS n
      FROM public.sales_contracts c JOIN public.sales_contract_items i ON i.contract_id = c.id WHERE c.status = 'ativo'`);
    expect(recurring).toBe(71_333);
    await openAndCapture(page, "contratos", "Contratos recorrentes");
    await expectTotal(page, "Receita recorrente mensal dos contratos", reaisOf(recurring));
    await expectTotal(page, "Contratos ativos", "3");
    numbers.contratos = { recurring };
    await shot(dono, info, "contratos");
  });

  await test.step("Indicadores: margem sem base com o aviso do que ficou de fora, inadimplência 15,00 %, PMR 31 e PMP 30 dias", async () => {
    const weighted = (direction: string) => `SELECT round(sum(s.principal_cents * (s.paid_on - d.competence_date))::numeric / sum(s.principal_cents))::text AS n
      FROM public.fin_settlements s JOIN public.fin_installments i ON i.id = s.installment_id JOIN public.fin_documents d ON d.id = i.document_id
      WHERE d.direction = '${direction}' AND s.kind = 'baixa' AND s.paid_on BETWEEN $1 AND $2 AND s.paid_on >= d.competence_date AND s.bank_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.fin_settlements r WHERE r.reversal_of = s.id)`;
    const [pmr, pmp] = [await db(weighted("receber"), DEC), await db(weighted("pagar"), DEC)];
    const due = await db("SELECT sum(i.amount_cents)::text AS n FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.direction = 'receber' AND i.status <> 'cancelada' AND i.due_date BETWEEN $1 AND $2", DEC);
    const late = await db("SELECT sum(i.amount_cents)::text AS n FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.direction = 'receber' AND i.status NOT IN ('cancelada', 'paga') AND i.due_date BETWEEN $1 AND '2026-12-20'", [DEC[0]]);
    expect({ pmr, pmp, due, late }).toEqual({ pmr: 31, pmp: 30, due: 100_000, late: 15_000 });
    const result = await openAndCapture(page, "indicadores", "Indicadores");
    const text = (await page.locator("main").innerText()).replace(/\s+/gu, " ");
    numbers.indicadores = { pmr, pmp, due, late, totais: result.totals, conferencia: result.reconciliation };
    // Nenhum item vendido tem custo lançado (o CMV do mês é de outro produto): não há margem, e a tela diz quanto ficou de fora (PEND-330).
    const leftOut = /R\$\s620,00 vendidos \(100,00\s?% do faturamento líquido\) ficaram de fora/u;
    for (const expected of [leftOut, /15,00 ?%/u, /31 dias/u, /30 dias/u]) expect.soft(text).toMatch(expected);
    await reconciles(page);
    expect(differences(result).every((value) => value === 0)).toBe(true);
    await shot(dono, info, "indicadores", true);
    // O PDF escreve o percentual como a tela, com espaço (FIX-W10).
    const pdf = await raw(dono, "/api/reports/library/indicadores/export?format=pdf&preset=mes_atual");
    expect(pdf.status).toBe(200);
    expect(pdfText(pdf.body).replace(/\s+/gu, " ")).toMatch(leftOut);
    expect(pdfText(pdf.body)).toMatch(/15,00[ \u00a0]%/u);
  });

  await test.step("DRE e fluxo: os números da tela do Financeiro na mesma sessão", async () => {
    // Novembro pela competência: 30000 + 70000 + 15000 + 5000 de receita e 20000 de despesa.
    const revenue = await db("SELECT sum(total_cents)::text AS n FROM public.fin_documents WHERE direction = 'receber' AND competence_date BETWEEN '2026-11-01' AND '2026-11-30'");
    const expense = await db("SELECT sum(total_cents)::text AS n FROM public.fin_documents WHERE direction = 'pagar' AND competence_date BETWEEN '2026-11-01' AND '2026-11-30'");
    expect({ revenue, expense }).toEqual({ revenue: 120_000, expense: 20_000 });
    const dre = (await api<{ report: LibraryResult }>(page, "GET", "/api/reports/library/dre_gerencial?preset=mes_anterior")).data.report;
    const flow = (await api<{ report: LibraryResult }>(page, "GET", "/api/reports/library/fluxo_caixa?preset=mes_atual")).data.report;
    await page.goto(`${REPORTS}?aba=biblioteca`);
    await page.getByRole("button", { name: /^Abrir .*DRE/u }).or(page.getByRole("link", { name: /^Abrir .*DRE/u })).first().click();
    await expect(page).toHaveURL(/fluxo-e-dre\?aba=dre/u);
    await expect(page.locator("main")).toContainText(reaisOf(revenue).replace(/\s/gu, "\u00a0"));
    await expect(page.locator("main")).toContainText(reaisOf(revenue - expense).replace(/\s/gu, "\u00a0"));
    expect(dre.totals).toMatchObject({ dre_receita_bruta: revenue, dre_resultado: revenue - expense });
    await shot(dono, info, "dre-financeiro");
    numbers.dre = { revenue, expense, biblioteca: dre.totals, conferencia: dre.reconciliation, tela: (await plain(page.locator("main"))).slice(0, 2_500) };
    expect(differences(dre).every((value) => value === 0)).toBe(true);
    // Baixas líquidas de estorno, com multa (14,00) e juros (2,57) da parcela paga em atraso: 1.080,00 + 16,57 = 1.096,57.
    const cash = (direction: string) => db(`SELECT sum(CASE s.kind WHEN 'baixa' THEN s.total_cents ELSE -s.total_cents END)::text AS n FROM public.fin_settlements s
      JOIN public.fin_installments i ON i.id = s.installment_id JOIN public.fin_documents d ON d.id = i.document_id WHERE d.direction = '${direction}' AND s.paid_on BETWEEN $1 AND $2`, DEC);
    const [moneyIn, moneyOut] = [await cash("receber"), await cash("pagar")];
    expect({ moneyIn, moneyOut }).toEqual({ moneyIn: 109_657, moneyOut: 40_000 });
    expect(flow.totals).toMatchObject({ fluxo_entradas_realizadas: moneyIn, fluxo_saidas_realizadas: moneyOut, saldo_contas: moneyIn - moneyOut });
    await openRoute(page, "/dashboard/fluxo-e-dre?aba=fluxo");
    for (const value of [moneyIn, moneyOut, moneyIn - moneyOut]) await expect(page.locator("main")).toContainText(reaisOf(value).replace(/\s/gu, "\u00a0"));
    await shot(dono, info, "fluxo-financeiro");
    numbers.fluxo = { biblioteca: flow.totals, conferencia: flow.reconciliation, tela: (await plain(page.locator("main"))).slice(0, 2_500) };
    expect(differences(flow).every((value) => value === 0)).toBe(true);
  });

  await test.step("F6-FECHO-REQ: Resumo da empresa, Tarefas, Produtos e serviços e Atendimentos também trazem a conferência", async () => {
    const lists = [
      ["tarefas", "Tarefas", await db("SELECT count(*)::text AS n FROM public.workspace_records WHERE resource = 'tasks'")],
      ["catalogo_itens", "Produtos e serviços", await db("SELECT count(*)::text AS n FROM public.catalog_items")],
      ["atendimentos", "Atendimentos", await db("SELECT count(*)::text AS n FROM public.inbox_conversations")],
    ] as const;
    for (const [key, title, count] of lists) {
      const result = await openAndCapture(page, key, title);
      await reconciles(page);
      expect(differences(result).every((value) => value === 0), key).toBe(true);
      expect(result.reconciliation.at(-1), key).toMatchObject({ reportCents: count, sourceCents: count });
      numbers[key] = { count, conferencia: result.reconciliation };
      if (key === "catalogo_itens") expect(result.reconciliation.map((line) => line.label)).toContain("Itens ativos (produtos, serviços e kits)");
    }
    const summary = await openAndCapture(page, "resumo_operacional", "Resumo da empresa");
    await reconciles(page);
    // Sete áreas ligadas, 23 números: cada um com a sua linha.
    expect(summary.reconciliation.length).toBeGreaterThanOrEqual(20);
    expect(differences(summary).every((value) => value === 0)).toBe(true);
    numbers.resumo = { conferencia: summary.reconciliation };
    await shot(dono, info, "resumo-da-empresa-conferido", true);
  });

  await test.step("passo 5: conversão do funil 66,67 % no resumo e a conferência diária sem divergência", async () => {
    const [won, lost] = [await db("SELECT count(*)::text AS n FROM public.crm_opportunities WHERE status = 'ganha'"), await db("SELECT count(*)::text AS n FROM public.crm_opportunities WHERE status = 'perdida'")];
    expect({ won, lost }).toEqual({ won: 2, lost: 1 });
    await openRoute(page, REPORTS);
    await expect(page.getByRole("group", { name: "Conversão do funil no período", exact: true })).toContainText(/66,67\s?%/u);
    await shot(dono, info, "resumo", true);
    const run = await runReportsWorker(page, company, "conferencia-relatorios", PLAN_NOW);
    const trail = await api<{ items: Array<{ action: string; summary: string }> }>(page, "GET", "/api/audit?resource=report_reconciliation");
    numbers.conferencia = { ticks: run.ticks, trilha: trail.data };
    record(info, "biblioteca", numbers);
    expect(await db("SELECT count(*)::text AS n FROM public.audit_trail WHERE action = 'reports.reconciliation.ok'")).toBe(1);
    expect(await db("SELECT count(*)::text AS n FROM public.audit_trail WHERE action IN ('reports.reconciliation.divergent', 'reports.reconciliation.incomplete')")).toBe(0);
  });
  await closePeople([dono], info, company);
});

test("F6-FECHO-REQ: avançar numa lista usa a última linha vista: tarefa criada no meio do caminho não repete nem esconde nenhuma", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-cursor", info);
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  // A rota limita as gravações por minuto: na recusa por excesso (429), espera a janela e tenta de novo, como uma pessoa faria.
  const create = (title: string) => expect.poll(async () => (await api(page, "POST", "/api/tasks", { title, status: "Pendente", priority: "Média" })).status,
    { message: `criar ${title}`, intervals: [5_000], timeout: 120_000 }).toBeLessThan(300);
  for (let index = 1; index <= 100; index += 1) await create(`Tarefa ${index} SINTETICO`);
  type Listed = { data: { report: { reconciliation: Array<{ label: string; reportCents: number; sourceCents: number; differenceCents: number }>; rows: Array<{ id: string }>; page: { page: number; total: number; nextCursor: string | null } } } };
  const answer = (cursor: boolean) => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/reports/library/tarefas" && url.searchParams.has("cursor") === cursor && response.ok();
  }).then(async (response) => ((await response.json()) as Listed).data.report);
  const opening = answer(false);
  await openReport(page, "tarefas", "Tarefas");
  const first = await opening;
  await expect(page.getByText("Página 1 de 2")).toBeVisible();
  // A conferência com tarefas de verdade (a empresa do passo 1 não tem nenhuma): 100 na tela, 100 na fonte.
  expect(first.reconciliation).toContainEqual(expect.objectContaining({ label: "Total de tarefas", reportCents: 100, sourceCents: 100, differenceCents: 0 }));
  await expect(page.getByText("O total confere com a fonte: sem diferença.")).toBeVisible();
  await create("Nova no meio do caminho SINTETICO");
  const advancing = answer(true);
  await page.getByRole("button", { name: "Próxima página" }).click();
  const second = await advancing;
  // São 101 (três páginas de 50 pela conta), mas o servidor diz que acabou: o rodapé acompanha o botão desligado.
  await expect(page.getByText("Página 2 de 2", { exact: true })).toBeVisible();
  // As 100 de antes, uma vez cada; a nova (a mais recente) está na primeira página, que é onde a ordem a põe. Não há terceira página.
  expect(second.page).toMatchObject({ page: 2, total: 101, nextCursor: null });
  expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(100);
  await expect(page.getByRole("button", { name: "Próxima página" })).toBeDisabled();
  await expect(listChanged(page)).toHaveText(CHANGED);
  await shot(dono, info, "lista-avanca-pela-ultima-linha");
  await page.getByRole("button", { name: "Página anterior" }).click();
  await expect(page.getByText(/^Página 1 de/u)).toBeVisible();
  // A primeira página guardada ainda não tem a tarefa nova; na segunda, o aviso leva a uma leitura nova, que a mostra.
  await expect(listChanged(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Próxima página" }).click();
  await expect(listChanged(page)).toHaveText(CHANGED);
  const rereading = answer(false);
  await page.getByRole("button", { name: "Voltar à primeira página" }).click();
  expect((await rereading).page).toMatchObject({ page: 1, total: 101 });
  await expect(page.getByText("Página 1 de 3", { exact: true })).toBeVisible();
  await expect(grid(page, "Tarefas").rows.first()).toContainText("Nova no meio do caminho SINTETICO");
  await expect(listChanged(page)).toHaveCount(0);
  await closePeople([dono], info, company);
});

type Inbox = { data: { report: { totals: Record<string, number | null>; period: { from: string; to: string }; reconciliation: Array<{ label: string; reportCents: number; sourceCents: number; differenceCents: number }>; rows: Array<{ id: string; cliente: string }>; page: { page: number; total: number; nextCursor: string | null } } } };
/** A resposta que a tela desenhou, da primeira página (sem cursor) ou da continuação. */
const inboxAnswer = (page: Page, cursor: boolean) => page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === "/api/reports/library/atendimentos" && url.searchParams.has("cursor") === cursor && response.ok();
}).then(async (response) => ((await response.json()) as Inbox).data.report);

test("Atendimentos: os quatro números batem com a fonte e a lista de três páginas não repete nem pula quando chega conversa", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-atend", info);
  await seed(probe, company, "atendimentos");
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  // Fora do prazo, escrito aqui: não resolvida e vencida — sem resposta vale o prazo da resposta; já respondida, o da solução.
  const byHand = async () => {
    const count = (where: string) => dbNumber(probe, company, `SELECT count(*)::text AS n FROM public.inbox_conversations WHERE ${where}`);
    return {
      operacional_conversas_total: await count("true"), operacional_conversas_pendentes: await count("status IN ('open', 'pending', 'assigned')"),
      operacional_conversas_atrasadas: await count("status <> 'resolved' AND ((first_responded_at IS NULL AND first_response_due_at < '2026-12-21T11:00:00Z') OR (first_responded_at IS NOT NULL AND resolution_due_at < '2026-12-21T11:00:00Z'))"),
      operacional_conversas_resolvidas: await count("status = 'resolved'"),
    };
  };
  const matches = async (report: Inbox["data"]["report"], numbers: Awaited<ReturnType<typeof byHand>>) => {
    expect(report.totals).toMatchObject(numbers);
    // Cartão do total e linha da conferência (o mesmo nome, o do catálogo).
    for (const [label, value] of [["Total de atendimentos", numbers.operacional_conversas_total], ["Atendimentos pendentes", numbers.operacional_conversas_pendentes],
      ["Atendimentos com SLA estourado", numbers.operacional_conversas_atrasadas], ["Atendimentos resolvidos", numbers.operacional_conversas_resolvidas]] as const) {
      await expectTotal(page, label, String(value));
      expect(report.reconciliation, label).toContainEqual(expect.objectContaining({ label, reportCents: value, sourceCents: value, differenceCents: 0 }));
    }
    await reconciles(page);
  };

  const before = await byHand();
  // 30 de cada situação; fora do prazo = 30 abertas + 15 em atendimento.
  expect(before).toEqual({ operacional_conversas_total: 120, operacional_conversas_pendentes: 90, operacional_conversas_atrasadas: 45, operacional_conversas_resolvidas: 30 });
  const known = new Set((await dbSelect<{ id: string }>(probe, company, "SELECT id::text AS id FROM public.inbox_conversations")).map((row) => row.id));
  const opening = inboxAnswer(page, false);
  await openReport(page, "atendimentos", "Atendimentos");
  const first = await opening;
  await matches(first, before);
  await expect(page.getByText("Página 1 de 3", { exact: true })).toBeVisible();
  await expect(listChanged(page)).toHaveCount(0);
  await shot(dono, info, "atendimentos-conferidos", true);

  await seed(probe, company, "atendimentosNovos");
  const next = async (footer: string) => {
    const advancing = inboxAnswer(page, true);
    await page.getByRole("button", { name: "Próxima página" }).click();
    const report = await advancing;
    await expect(page.getByText(footer, { exact: true })).toBeVisible();
    return report;
  };
  const second = await next("Página 2 de 3");
  await expect(listChanged(page)).toHaveText(CHANGED);
  await shot(dono, info, "atendimentos-lista-mudou", true);
  const third = await next("Página 3 de 3");
  await expect(page.getByRole("button", { name: "Próxima página" })).toBeDisabled();
  expect([first, second, third].map((report) => report.rows.length)).toEqual([50, 50, 21]);
  expect(third.page).toMatchObject({ page: 3, total: 122, nextCursor: null });
  const seen = [...first.rows, ...second.rows, ...third.rows];
  // Nenhuma repetida; as 120 de antes, todas; a que chegou no meio aparece; a do topo cabe na página já vista e não empurra ninguém.
  expect(new Set(seen.map((row) => row.id)).size).toBe(121);
  expect(seen.filter((row) => known.has(row.id))).toHaveLength(120);
  expect(second.rows.map((row) => row.cliente)).toContain("Nova no meio SINTETICO");
  expect(seen.map((row) => row.cliente)).not.toContain("Nova no topo SINTETICO");
  const after = await byHand();
  expect(after).toEqual({ operacional_conversas_total: 122, operacional_conversas_pendentes: 92, operacional_conversas_atrasadas: 45, operacional_conversas_resolvidas: 30 });
  await matches(third, after);
  await shot(dono, info, "atendimentos-ultima-pagina");
  // O botão do aviso lê de novo no servidor: a do topo está lá e o aviso some.
  const again = inboxAnswer(page, false);
  await page.getByRole("button", { name: "Voltar à primeira página" }).click();
  expect((await again).rows[0]!.cliente).toBe("Nova no topo SINTETICO");
  await expect(page.getByText("Página 1 de 3", { exact: true })).toBeVisible();
  await expect(grid(page, "Atendimentos").rows.first()).toContainText("Nova no topo SINTETICO");
  await expect(listChanged(page)).toHaveCount(0);

  await test.step("a visão salva avisa e volta do mesmo jeito", async () => {
    const name = "Atendimentos SINTETICO";
    await page.getByRole("button", { name: "Salvar visão" }).click();
    const panel = page.getByRole("dialog", { name: "Salvar visão" });
    await panel.getByLabel("Nome da visão").fill(name);
    await panel.getByRole("button", { name: "Salvar visão" }).click();
    await expect(panel).toBeHidden();
    await page.goto(`${REPORTS}?aba=visoes-salvas`);
    await page.getByRole("button", { name: `Abrir ${name}` }).click();
    await expect(page.getByText("122 linhas", { exact: true })).toBeVisible();
    await seed(probe, company, "atendimentosNovos");
    await page.getByRole("button", { name: "Próxima página" }).click();
    await expect(page.getByText("124 linhas", { exact: true })).toBeVisible();
    await expect(listChanged(page)).toHaveText(CHANGED);
    await shot(dono, info, "visao-lista-mudou");
    await page.getByRole("button", { name: "Voltar à primeira página" }).click();
    await expect(page.getByText("Página 1 de 3", { exact: true })).toBeVisible();
    // Agora são duas "no topo": a leitura é nova, não a guardada.
    await expect(page.getByText("124 linhas", { exact: true })).toBeVisible();
    await expect(page.locator("main").locator("tbody tr, li").filter({ hasText: "Nova no topo SINTETICO" })).toHaveCount(2);
    await expect(listChanged(page)).toHaveCount(0);
  });
  record(info, "atendimentos", { antes: before, depois: after, paginas: [first, second, third].map((report) => ({ linhas: report.rows.length, page: { ...report.page, nextCursor: report.page.nextCursor === null ? null : "(texto)" } })), conferencia: first.reconciliation });
  await closePeople([dono], info, company);
});

test("J2-D19: lista aberta na virada do dia: a tela explica e volta à primeira página", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-virada", info);
  await seed(probe, company, "atendimentos");
  // 23:58:30 de 21/12 em Brasília; o relógio da API anda sozinho e o "mês atual" muda à meia-noite.
  const eve = "2026-12-22T02:58:30.000Z";
  try {
    await setServerClock(probe, eve);
    const started = Date.now();
    const dono = await openPerson(browser, info, company, "dono", { now: eve });
    const { page } = dono;
    const opening = inboxAnswer(page, false);
    await openReport(page, "atendimentos", "Atendimentos");
    expect((await opening).period).toMatchObject({ from: "2026-12-01", to: "2026-12-21" });
    await expect(page.getByText("Página 1 de 3", { exact: true })).toBeVisible();
    await page.waitForTimeout(Math.max(0, 95_000 - (Date.now() - started)));
    await page.getByRole("button", { name: "Próxima página" }).click();
    await expect(page.getByRole("heading", { name: "A lista mudou desde a última página" })).toBeVisible();
    await expectOnlyPanelNotice(page);
    await shot(dono, info, "lista-virada-do-dia", true);
    await page.getByRole("button", { name: "Voltar à primeira página" }).click();
    await expect(page.getByText("Página 1 de 3", { exact: true })).toBeVisible();
    // A primeira página é a de hoje, e dela se consegue avançar.
    await expect.soft(page.getByTestId("relatorio-meta")).toContainText("01/12/2026 a 22/12/2026");
    await page.getByRole("button", { name: "Próxima página" }).click();
    await shot(dono, info, "lista-virada-do-dia-de-volta");
    await expect(page.getByText("Página 2 de 3", { exact: true })).toBeVisible();
    // A única tela de aviso é a que este teste provocou.
    expect(dono.screenErrors).toEqual([expect.stringContaining("A lista mudou desde a última página")]);
    dono.screenErrors.length = 0;
    await closePeople([dono], info, company, [/^400 \/api\/reports\/library\/atendimentos$/u]);
  } finally {
    await setServerClock(probe, PLAN_NOW);
  }
});

test("J2-D19: visão salva aberta na virada do dia também volta à primeira página de hoje", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-visao", info);
  await seed(probe, company, "atendimentos");
  // Mais folga que no teste da Biblioteca: antes de abrir a visão é preciso salvá-la. A virada é à meia-noite de 21 para 22/12.
  const eve = "2026-12-22T02:57:30.000Z";
  const name = "Atendimentos do mês SINTETICO";
  try {
    await setServerClock(probe, eve);
    const started = Date.now();
    const dono = await openPerson(browser, info, company, "dono", { now: eve });
    const { page } = dono;
    await openReport(page, "atendimentos", "Atendimentos");
    await page.getByRole("button", { name: "Salvar visão" }).click();
    const panel = page.getByRole("dialog", { name: "Salvar visão" });
    await panel.getByLabel("Nome da visão").fill(name);
    await panel.getByRole("button", { name: "Salvar visão" }).click();
    await expect(panel).toBeHidden();
    await page.goto(`${REPORTS}?aba=visoes-salvas`);
    await page.getByRole("button", { name: `Abrir ${name}` }).click();
    const footer = (text: string) => expect(page.getByText(text, { exact: true })).toBeVisible();
    await footer("Página 1 de 3");
    await expect(page.locator("main")).toContainText("01/12/2026 a 21/12/2026");
    await page.waitForTimeout(Math.max(0, 155_000 - (Date.now() - started)));
    await page.getByRole("button", { name: "Próxima página" }).click();
    await expect(page.getByRole("heading", { name: "A lista mudou desde a última página" })).toBeVisible();
    await shot(dono, info, "visao-virada-do-dia");
    await page.getByRole("button", { name: "Voltar à primeira página" }).click();
    await footer("Página 1 de 3");
    await expect.soft(page.locator("main")).toContainText("01/12/2026 a 22/12/2026");
    await page.getByRole("button", { name: "Próxima página" }).click();
    await footer("Página 2 de 3");
    expect(dono.screenErrors).toEqual([expect.stringContaining("A lista mudou desde a última página")]);
    dono.screenErrors.length = 0;
    await closePeople([dono], info, company, [/^400 \/api\/reports\/views\/[0-9a-f-]+\/run$/u]);
  } finally {
    await setServerClock(probe, PLAN_NOW);
  }
});

test("passo 1: faturado dos contratos bate com a cobrança e o título", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-contr", info);
  await seed(probe, company, "contratos");
  const dono = await openPerson(browser, info, company, "dono");
  const billed = await dbNumber(probe, company, "SELECT round(sum(amount) * 100)::bigint::text AS n FROM public.sales_contract_billings WHERE competence = '2026-12' AND status = 'gerada'");
  const titles = await dbNumber(probe, company, "SELECT sum(total_cents)::text AS n FROM public.fin_documents WHERE origin = 'contrato' AND competence_date BETWEEN '2026-12-01' AND '2026-12-31'");
  expect({ billed, titles }).toEqual({ billed: 33_000, titles: 33_000 });
  const result = await openAndCapture(dono.page, "contratos", "Contratos recorrentes");
  await expectTotal(dono.page, "Faturado dos contratos na competência", reaisOf(billed));
  await reconciles(dono.page);
  expect(differences(result).every((value) => value === 0)).toBe(true);
  await shot(dono, info, "contratos-faturado");
  await closePeople([dono], info, company);
});

test("passo 5: saúde do cliente é estimativa, com a conta à vista e as limitações", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-saude", info);
  await seed(probe, company, "saude");
  const dono = await openPerson(browser, info, company, "dono");
  await openRoute(dono.page, "/dashboard/saude-negocio");
  const main = dono.page.locator("main");
  // Ávila (100×30 + 65×30 + 85×20 + 70×20) ÷ 100 = 80,5 → 80; Bruna sem dado 50; Caio (50×30 + 55×30 + 50×20 + 85×20) ÷ 100 = 58,5 → 58.
  for (const [name, score] of [["Ávila", 80], ["Bruna", 50], ["Caio", 58]] as const) await expect(main.getByRole("progressbar", { name: `Pontuação estimada de ${name} SINTETICO: ${score} de 100` })).toBeVisible();
  expect(await main.getByText("Estimativa", { exact: true }).count()).toBeGreaterThanOrEqual(3);
  const limits = main.getByRole("region", { name: "Limitações desta estimativa" });
  expect(await limits.getByRole("listitem").count()).toBeGreaterThan(0);
  await shot(dono, info, "saude-do-cliente", true);
  await closePeople([dono], info, company);
});
