import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, api, assignProfile, closePeople, control, newCompany, openPerson, openReport, openRoute, plain, raw, record, reportPath, rowWith,
  seed, setServerClock, shot, type F6UserKey, type Person,
} from "./helpers/f6-aceite";

/**
 * F6-J2 — acesso: (5) nenhum botão de relatório termina em recusa, (6) contagem cega em relatório e exportação, (7) login novo mostra menu
 * e empresa sem recarregar. `closePeople` reprova qualquer 4xx/5xx que a tela tenha recebido: é essa a prova do ponto 5.
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

const TABS = ["visao-geral", "biblioteca", "meus-relatorios", "visoes-salvas", "exportacoes", "envios"];
const BLIND = "Oculto (contagem cega)";
const settled = (page: Page) => expect(page.locator("main").getByText(/^Carregando/u)).toHaveCount(0);

/** Anda por todas as abas, abre todo relatório oferecido e baixa o CSV de cada um. Devolve o que foi oferecido. */
async function walkEverything(person: Person): Promise<string[]> {
  const { page } = person;
  for (const tab of TABS) {
    await page.goto(`${REPORTS}?aba=${tab}`);
    await expect(page.getByRole("tab", { selected: true })).toBeVisible();
    await settled(page);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: /Sem acesso|sem permissão|Não foi possível/iu }), `${person.key} · ${tab}`).toHaveCount(0);
  }
  // Visão geral: cada área oferecida tem CSV e "Ver a lista"; todos têm de funcionar.
  await page.goto(`${REPORTS}?aba=visao-geral`);
  await expect(page.getByTestId("resumo-meta")).toBeVisible();
  const lists = await page.getByRole("button", { name: /^Ver a lista/u }).or(page.getByRole("link", { name: /^Ver a lista/u })).count();
  for (let index = 0; index < lists; index += 1) {
    await page.getByRole("button", { name: /^Ver a lista/u }).or(page.getByRole("link", { name: /^Ver a lista/u })).nth(index).click();
    await settled(page);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: /Sem acesso|sem permissão|Não foi possível|indisponível/iu }), `${person.key} · lista ${index}`).toHaveCount(0);
    await page.goto(`${REPORTS}?aba=visao-geral`);
    await expect(page.getByTestId("resumo-meta")).toBeVisible();
  }
  await page.goto(`${REPORTS}?aba=biblioteca`);
  await expect(page.getByTestId("biblioteca-grade").first()).toBeVisible();
  const offered = await page.getByTestId("biblioteca-grade").locator("a, button").evaluateAll((nodes) => nodes.map((node) => ({ label: node.getAttribute("aria-label")!, href: node.getAttribute("href") })));
  const labels: string[] = [];
  for (const { label, href } of offered) {
    labels.push(label);
    if (page.url() !== `${REPORTS}?aba=biblioteca`) await page.goto(`${REPORTS}?aba=biblioteca`);
    await page.getByRole(href ? "link" : "button", { name: label, exact: true }).click();
    if (href) { await expect(page).not.toHaveURL(/aba=biblioteca/u); await settled(page); await page.waitForLoadState("networkidle"); continue; }
    await expect(page.getByTestId("relatorio-meta"), `${person.key} · ${label}`).toBeVisible();
    const csv = page.getByRole("group", { name: "Exportar" }).getByRole("button", { name: "Exportar CSV" });
    await expect(csv).toBeEnabled();
    const [file] = await Promise.all([page.waitForEvent("download"), csv.click()]);
    expect(await file.failure()).toBeNull();
  }
  return labels;
}

test("ponto 5: cada perfil só vê relatório e botão que o servidor aceita", async ({ browser, page: probe }, info) => {
  // 15 min: este percorre todo relatório e CSV de cinco pessoas (perto de 3000 pedidos). Sozinho leva de 4 a 7 min; com outras baterias na mesma máquina passou de 10, sem pedido nem consulta a mais.
  test.setTimeout(900_000);
  // Cada pessoa é fechada (e conferida) assim que termina: navegador parado continua gravando vídeo, e fechar os sete no fim passava de 10 minutos.
  const keys: F6UserKey[] = ["dono", "financeiro", "leitor", "parcial", "ana"];
  const company = await newCompany(probe, "f6-perfis", info, ["financeiro", "leitor", "parcial", "ana", "vendedor", "operador"]);
  const ids = await seed(probe, company, "principal");
  for (const key of ["vendedor", "operador"] as const) await test.step(`${key}: sem acesso a relatórios, sem o item no menu`, async () => {
    const person = await openPerson(browser, info, company, key);
    await openRoute(person.page, "/dashboard");
    await expect(person.page.getByRole("link", { name: "Relatórios", exact: true })).toHaveCount(0);
    await person.page.goto(REPORTS);
    await expect(person.page.getByRole("heading", { name: "Sem permissão para ver esta tela" })).toBeVisible();
    await expect(person.page.getByRole("tab")).toHaveCount(0);
    // Só a tela: o "Novo" do cabeçalho é de quem pode criar venda ou cliente e não leva a relatório.
    await expect(person.page.locator("main").getByRole("button", { name: /^(Exportar|Novo|Abrir)/u })).toHaveCount(0);
    await shot(person, info, `perfil-${key}-sem-acesso`);
    await closePeople([person], info, company);
  });
  const seen: Record<string, string[]> = {};
  for (const key of keys) {
    const person = await openPerson(browser, info, company, key);
    if (key === "dono") {
      await assignProfile(person, company, "ana", "Vendedora com relatórios", [{ resource: "reports", actions: ["view"] }, { resource: "sales", actions: ["view"], ownOnly: true }]);
      await assignProfile(person, company, "parcial", "Financeiro do CC1", [{ resource: "reports", actions: ["view"] }, { resource: "finance_receivables", actions: ["view"] }, { resource: "finance_payables", actions: ["view"] }], [ids.cc1]);
    }
    await test.step(`${key}: todas as abas, todos os relatórios e o CSV de cada um`, async () => {
      seen[key] = await walkEverything(person);
      // A lista da tela é a do servidor: nem a mais (acaba em recusa), nem a menos (função escondida).
      const library = await api<{ items: Array<{ title: string }> }>(person.page, "GET", "/api/reports/library");
      for (const item of library.data.items) expect(seen[key], `${key} · ${item.title}`).toContain(`Abrir ${item.title}`);
      await person.page.goto(`${REPORTS}?aba=biblioteca`);
      await expect(person.page.getByTestId("biblioteca-grade").first()).toBeVisible();
      await shot(person, info, `perfil-${key}-biblioteca`);
      await closePeople([person], info, company);
    });
  }
  record(info, "perfis", seen);
  expect(seen.dono!.length).toBeGreaterThan(seen.ana!.length);
  expect(seen.ana!.join()).not.toMatch(/DRE|Compras|CMV|Posição de estoque/u);
});

test("ponto 6: na contagem cega, quem não aprova inventário não lê a quantidade em relatório nem em arquivo", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-cega", info, ["conferente"]);
  await seed(probe, company, "principal");
  await seed(probe, company, "cega");
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "conferente", "Conferente", [{ resource: "reports", actions: ["view", "create"] }, { resource: "inventory", actions: ["view", "edit"] }]);
  const conferente = await openPerson(browser, info, company, "conferente");

  await test.step("quem aprova vê o número; quem não aprova não o lê", async () => {
    await openReport(dono.page, "estoque", "Posição de estoque");
    await expect(rowWith(dono.page, "Posição de estoque", "Produto P SINTETICO")).toContainText(/(?<!\d)17(?![\d.,])/u);
    await openReport(conferente.page, "estoque", "Posição de estoque");
    const row = rowWith(conferente.page, "Posição de estoque", "Produto P SINTETICO");
    await expect(row).not.toContainText(/(?<!\d)17(?![\d.,])/u);
    // O valor e o custo médio entregariam a quantidade por divisão (187,00 ÷ 11,0000 = 17).
    await expect(row).not.toContainText(/187,00/u);
    await shot(conferente, info, "cega-estoque", true);
    await openReport(conferente.page, "movimentacoes_estoque", "Movimentações de estoque");
    await expect(rowWith(conferente.page, "Movimentações de estoque", "Produto P SINTETICO").first()).toContainText(BLIND);
    await shot(conferente, info, "cega-movimentacoes");
  });
  await test.step("arquivos: CSV, XLSX e PDF sem a quantidade", async () => {
    const found: Record<string, unknown> = {};
    for (const key of ["estoque", "movimentacoes_estoque"]) {
      const answer = await raw(conferente, `/api/reports/library/${key}/export?format=csv&preset=mes_atual`);
      expect(answer.status).toBe(200);
      const lines = answer.body.toString("utf8").split("\r\n").filter((line) => line.includes("Produto P SINTETICO"));
      expect(lines.length, key).toBeGreaterThan(0);
      found[key] = lines;
      for (const line of lines) {
        expect(line).not.toMatch(/17,000|187,00|-?\d+,\d{3}(;|$)/u);
      }
    }
    const [file] = await Promise.all([conferente.page.waitForEvent("download"), (async () => {
      await openReport(conferente.page, "estoque", "Posição de estoque");
      await conferente.page.getByRole("button", { name: "Exportar PDF" }).click();
    })()]);
    expect(await file.failure()).toBeNull();
    record(info, "contagem-cega-csv", found);
  });
  await test.step("construtor: o produto em contagem sai do resultado, com aviso", async () => {
    const body = { dataset: "movimentos_estoque", dimensions: ["produto"], measures: ["quantidade_movimentada"], filters: [], sort: [], period: { preset: "mes_atual" }, comparison: "nenhuma" };
    const answer = await api<{ report: { partial: boolean; blindCount?: boolean } }>(conferente.page, "POST", "/api/reports/definitions/preview", { definition: body });
    expect(answer.status, JSON.stringify(answer.error)).toBe(200);
    const text = JSON.stringify(answer.data);
    record(info, "contagem-cega-construtor", answer.data);
    expect(text).not.toContain("Produto P SINTETICO");
    expect(text).toMatch(/contagem/iu);
    expect(answer.data.report).toMatchObject({ partial: true, blindCount: true });
    const approver = await api<{ report: { partial: boolean; blindCount?: boolean } }>(dono.page, "POST", "/api/reports/definitions/preview", { definition: body });
    expect(approver.data.report.partial).toBe(false);
    expect(approver.data.report.blindCount ?? false).toBe(false);
    expect(JSON.stringify(approver.data)).toContain("Produto P SINTETICO");
    const { page } = conferente;
    await page.goto(`${REPORTS}?aba=meus-relatorios`);
    await page.getByRole("button", { name: "Novo relatório", exact: true }).click();
    await page.getByLabel("Nome do relatório").fill("Movimentos SINTETICO");
    await page.getByRole("radio", { name: /^Movimentos do estoque/u }).check();
    await page.getByRole("group", { name: /^Agrupar por/u }).getByRole("checkbox", { name: "Produto", exact: true }).check();
    await page.getByRole("group", { name: /^Medidas/u }).getByRole("checkbox", { name: "Quantidade movimentada no estoque", exact: true }).check();
    await page.getByRole("button", { name: "Pré-visualizar" }).click();
    const preview = page.getByRole("region", { name: "Prévia" });
    await expect(preview.getByText("Parte dos dados não aparece pelo seu acesso.")).toBeVisible();
    await expect(preview).not.toContainText("Produto P SINTETICO");
    await shot(conferente, info, "cega-construtor", true);
  });
  await test.step("nenhum relatório oferecido entrega a quantidade por outro caminho", async () => {
    const library = await api<{ items: Array<{ key: string }> }>(conferente.page, "GET", "/api/reports/library");
    for (const { key } of library.data.items) {
      const answer = await api<{ report: { rows: Array<Record<string, unknown>> } }>(conferente.page, "GET", `/api/reports/library/${key}?preset=mes_atual`);
      const rows = (answer.data.report?.rows ?? []).filter((row) => JSON.stringify(row).includes("Produto P SINTETICO"));
      for (const row of rows) {
        const numbers = Object.entries(row).filter(([name, value]) => /quant|qtd|saldo/iu.test(name) && typeof value === "number");
        expect(numbers, `${key}: ${JSON.stringify(row)}`).toEqual([]);
      }
    }
  });
  await closePeople([dono, conferente], info, company);
});

test("ponto 7: login novo mostra menu e empresa sem recarregar, também ao trocar de pessoa", async ({ browser, page: probe }, info) => {
  const [one, two] = [await newCompany(probe, "f6-login-a", info, ["vendedor"]), await newCompany(probe, "f6-login-b", info)];
  const phone = info.project.name === "mobile-chromium";
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo", baseURL: "http://localhost:4206", serviceWorkers: "block" });
  await context.clock.install({ time: new Date(PLAN_NOW) });
  const page = await context.newPage();
  const problems: string[] = [];
  let loads = 0;
  page.on("load", () => { loads += 1; });
  page.on("console", (message) => { if (message.type() === "error") problems.push(message.text().slice(0, 200)); });
  page.on("response", (response) => { if (response.status() >= 400) problems.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  const openMenu = async () => { if (phone) await page.getByRole("button", { name: "Mais", exact: true }).click(); };
  const enter = async (user: { email: string; password: string }, company: string, visible: string, hidden?: string) => {
    await expect(page.getByRole("textbox", { name: "E-mail" })).toBeVisible();
    const before = loads;
    await page.getByRole("textbox", { name: "E-mail" }).fill(user.email);
    await page.getByRole("textbox", { name: "Senha", exact: true }).fill(user.password);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard/u);
    await expect(page.getByRole("button", { name: new RegExp(`^Empresa atual: ${company}`, "u") })).toBeVisible();
    await openMenu();
    await expect(page.getByRole("link", { name: visible, exact: true }).first()).toBeVisible();
    if (hidden) await expect(page.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);
    expect(loads - before, "a página não recarregou").toBe(0);
    if (phone) await page.keyboard.press("Escape");
  };
  const leave = async () => {
    await page.getByRole("button", { name: /^Conta de/u }).click();
    await page.getByRole("menuitem", { name: /^Sair/u }).click();
  };
  await page.goto("/auth/login");
  await enter(one.users.dono!, one.name, "Relatórios");
  await leave();
  // Mesmo aparelho, outra pessoa e outra empresa: nada da anterior fica na tela.
  await enter(one.users.vendedor!, one.name, "Vendas", "Relatórios");
  await leave();
  await enter(two.users.dono!, two.name, "Relatórios");
  await expect(page.locator("body")).not.toContainText(one.name);
  await page.goto(reportPath("vendas"));
  await expect(page.getByTestId("relatorio-meta")).toBeVisible();
  expect((await plain(page.locator("main")))).toContain("R$ 0,00");
  record(info, "login-novo", { problemas: problems });
  expect(problems).toEqual([]);
  await context.close();
});

/*
 * Defeitos achados na F6-J2, um teste para cada: o comportamento certo, sem marca de falha esperada. Reprovam enquanto a correção não entra.
 */
test("J2-D1: a contagem cega diz o motivo também na Posição de estoque", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d1", info, ["conferente"]);
  await seed(probe, company, "principal");
  await seed(probe, company, "cega");
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "conferente", "Conferente", [{ resource: "reports", actions: ["view"] }, { resource: "inventory", actions: ["view", "edit"] }]);
  const conferente = await openPerson(browser, info, company, "conferente");
  await openReport(conferente.page, "estoque", "Posição de estoque");
  await expect(rowWith(conferente.page, "Posição de estoque", "Produto P SINTETICO")).toContainText(BLIND);
  await closePeople([dono, conferente], info, company);
});
test("J2-D2: sair do sistema não faz pedido recusado", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d2", info);
  const dono = await openPerson(browser, info, company, "dono");
  await dono.page.getByRole("button", { name: /^Conta de/u }).click();
  await dono.page.getByRole("menuitem", { name: /^Sair/u }).click();
  await expect(dono.page.getByRole("textbox", { name: "E-mail" })).toBeVisible();
  await dono.page.waitForLoadState("networkidle");
  await closePeople([dono], info, company);
});
test("J2-D3: recentes e favoritos são de cada pessoa, não da empresa", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d3", info, ["vendedor"]);
  const dono = await openPerson(browser, info, company, "dono");
  const saved = dono.page.waitForResponse((response) => response.url().endsWith("/api/workspace/recents") && (response.request().postData() ?? "").includes("/dashboard/relatorios"));
  await openRoute(dono.page, "/dashboard/relatorios");
  await saved;
  const vendedor = await openPerson(browser, info, company, "vendedor");
  await openRoute(vendedor.page, "/dashboard");
  await shot(vendedor, info, "recentes-de-cada-pessoa");
  const layout = await api<{ recents: Array<{ path: string }> }>(vendedor.page, "GET", "/api/workspace");
  record(info, "recentes-de-cada-pessoa", layout.data.recents);
  expect(layout.data.recents.map((item) => item.path)).not.toContain("/dashboard/relatorios");
  await closePeople([dono, vendedor], info, company);
});
test("J2-D8: abrir Vendas do caixa não pede o catálogo de quem não tem acesso a ele", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d8", info, ["financeiro"]);
  const financeiro = await openPerson(browser, info, company, "financeiro");
  await financeiro.page.goto(`${REPORTS}?aba=biblioteca`);
  await financeiro.page.getByRole("link", { name: "Abrir Vendas do caixa", exact: true }).click();
  await expect(financeiro.page).not.toHaveURL(/aba=biblioteca/u);
  await financeiro.page.waitForLoadState("networkidle");
  await closePeople([financeiro], info, company);
});
test("J2-D10: quem só lê também guarda os próprios recentes, sem pedido recusado", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-d10", info, ["leitor"]);
  const leitor = await openPerson(browser, info, company, "leitor");
  const saved = leitor.page.waitForResponse((response) => response.url().endsWith("/api/workspace/recents") && (response.request().postData() ?? "").includes("/dashboard/relatorios"));
  await openRoute(leitor.page, "/dashboard/relatorios");
  expect((await saved).status()).toBe(200);
  await closePeople([leitor], info, company);
});
test("J2-D3: atalhos antigos, de quando o registro era da empresa, só ficam com quem comprovadamente os criou", async ({ browser, page: probe }, info) => {
  const phone = info.project.name === "mobile-chromium";
  const [favorite, visited] = ["Favorito antigo SINTETICO", "Acesso antigo SINTETICO"];
  const scenes = [
    { key: "f6-ant-a", updatedBy: "dono" as const, keeps: true, title: "a dona criou e gravou por último: o favorito é dela; o acesso antigo não é de ninguém" },
    { key: "f6-ant-b", updatedBy: "vendedor" as const, keeps: false, title: "outra pessoa gravou por último: não dá para saber de quem era, ninguém recebe" },
  ];
  const seen: Record<string, unknown> = {};
  for (const scene of scenes) await test.step(scene.title, async () => {
    const company = await newCompany(probe, scene.key, info, ["vendedor"]);
    const data = { recordType: "workspace_layout", layout: {
      favorites: [{ id: "agenda", kind: "page", label: favorite, path: "/dashboard/agenda", order: 0, favoritedAt: "2026-12-01T12:00:00.000Z" }],
      recents: [{ id: "tarefas", kind: "page", label: visited, path: "/dashboard/tarefas", lastVisitedAt: "2026-12-01T12:00:00.000Z", visits: 1 }], preferences: {} } };
    await control(probe, "/semear", { company: company.key, statements: [["INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES (gen_random_uuid(), $1, $2, 'modules', $3::jsonb, $4, $5)",
      [company.tenantId, company.companyId, JSON.stringify(data), company.users.dono!.id, company.users[scene.updatedBy]!.id]]] });
    const people: Person[] = [];
    // O vendedor entra primeiro: o uso dele não pode tirar da dona o que era dela.
    for (const key of ["vendedor", "dono"] as const) {
      const person = await openPerson(browser, info, company, key);
      people.push(person);
      await openRoute(person.page, "/dashboard");
      if (phone) await person.page.getByRole("button", { name: "Mais", exact: true }).click();
      await expect(person.page.getByText("Meu Workspace").first()).toBeVisible();
      await expect(person.page.getByRole("link", { name: favorite })).toHaveCount(key === "dono" && scene.keeps ? 1 : 0);
      await expect(person.page.getByRole("link", { name: visited })).toHaveCount(0);
      await shot(person, info, `atalhos-antigos-${scene.key}-${key}`);
      const layout = await api<{ favorites: Array<{ label: string }>; recents: Array<{ label: string }> }>(person.page, "GET", "/api/workspace");
      seen[`${scene.key} ${key}`] = { favoritos: layout.data.favorites.map((item) => item.label), recentes: layout.data.recents.map((item) => item.label) };
      expect(layout.data.favorites.map((item) => item.label)).toEqual(key === "dono" && scene.keeps ? [favorite] : []);
      expect(layout.data.recents.map((item) => item.label)).not.toContain(visited);
    }
    await closePeople(people, info, company);
  });
  record(info, "atalhos-antigos", seen);
});
