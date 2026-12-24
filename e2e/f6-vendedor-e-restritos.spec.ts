import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, api, assignProfile, closePeople, dbSelect, newCompany, openPerson, openRoute, pdfText, plain, record, seed, setServerClock, shot, type Person,
} from "./helpers/f6-aceite";

/** F6-J2 — quem não vê tudo: o Vendedor pronto vende e baixa o PDF sem pedido recusado, e o Início diz o que a pessoa não vê. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

test("Vendedor: formulário de venda e PDF do orçamento funcionam sem nenhum pedido proibido", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-vend", info, ["vendedor"]);
  await seed(probe, company, "principal");
  const vendedor = await openPerson(browser, info, company, "vendedor");
  const { page } = vendedor;
  const asked = new Set<string>();
  page.on("request", (request) => { const { pathname } = new URL(request.url()); if (pathname.startsWith("/api/")) asked.add(`${request.method()} ${pathname}`); });

  await test.step("venda avulsa: o formulário abre inteiro", async () => {
    await openRoute(page, "/dashboard/vendas/novo?novo=venda");
    await expect(page.getByRole("form", { name: "Nova venda" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByText("Não foi possível carregar a lista")).toHaveCount(0);
    await shot(vendedor, info, "vendedor-nova-venda", true);
  });

  const number = await test.step("orçamento: cliente, item, validade da empresa e salvar", async () => {
    await openRoute(page, "/dashboard/vendas/novo?novo=orcamento");
    const form = page.getByRole("form", { name: "Novo orçamento" });
    await expect(form.getByText(/^Em branco: vale \d+ dias/u)).toBeVisible();
    await form.getByLabel("Cliente *").fill("Cliente SINTETICO");
    await form.getByRole("list", { name: "Clientes encontrados" }).getByRole("button", { name: /^Cliente SINTETICO/u }).first().click();
    await form.getByRole("button", { name: "Adicionar item" }).click();
    await form.getByLabel("Item 1", { exact: true }).fill("Parafuso");
    await form.getByRole("list", { name: "Itens do catálogo encontrados para o item 1" }).getByRole("button", { name: /^Parafuso SINTETICO/u }).first().click();
    await form.getByLabel("Quantidade do item 1").fill("3");
    await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("10,00");
    await form.getByRole("button", { name: "Salvar", exact: true }).click();
    const panel = page.getByRole("dialog", { name: /^Orçamento nº \d+/u });
    // 3 × 10,00.
    await expect(panel).toContainText(/R\$\s30,00/u);
    return Number(/nº (\d+)/u.exec(await plain(panel))![1]);
  });

  await test.step("PDF do orçamento: baixa, com cliente, item e total", async () => {
    const panel = page.getByRole("dialog", { name: /^Orçamento nº \d+/u });
    const [file] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: "Baixar PDF do orçamento" }).click()]);
    expect(file.suggestedFilename()).toMatch(new RegExp(`^orcamento-${number}(-.+)?\\.pdf$`, "u"));
    await expect(panel.getByRole("status").filter({ hasText: `PDF do orçamento nº ${number} baixado.` })).toHaveCount(1);
    const bytes = readFileSync(await file.path());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const text = pdfText(bytes).replace(/\s+/gu, " ");
    for (const part of ["Cliente SINTETICO", "Parafuso SINTETICO", "30,00"]) expect(text).toContain(part);
    await shot(vendedor, info, "vendedor-orcamento-pdf", true);
  });
  await test.step("orçamento já salvo não volta como rascunho", async () => {
    // O rascunho é gravado 1 s depois da última mudança: espera passar antes de reabrir.
    await page.waitForTimeout(1_500);
    await openRoute(page, "/dashboard/vendas/novo?novo=orcamento");
    const form = page.getByRole("form", { name: "Novo orçamento" });
    await expect(form.getByLabel("Cliente *")).toHaveValue("");
    await expect(page.getByText("Recuperamos o que você estava preenchendo")).toHaveCount(0);
  });
  const requests = [...asked].filter((line) => /settings|rules|finance\/|parties/u.test(line)).sort();
  record(info, "vendedor-pedidos", requests);
  expect(requests).toContain("GET /api/sales/rules");
  expect(requests).not.toContain("GET /api/sales/settings");
  // Sem tolerância: qualquer 4xx no caminho do Vendedor reprova.
  await closePeople([vendedor], info, company);
});

test("Início: quem não vê agenda, conversas e contas a receber lê isso na tela", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-inicio", info, ["conferente"]);
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "conferente", "Só estoque", [{ resource: "inventory", actions: ["view"] }]);
  const conferente = await openPerson(browser, info, company, "conferente");
  await openRoute(conferente.page, "/dashboard");
  const main = conferente.page.locator("main");
  // Uma vez cada, no lugar do dado; e a faixa do alto cita a Agenda junto das outras áreas.
  const notSeen = (what: string) => main.getByText(`Você não vê ${what}. Peça acesso a quem administra a empresa.`, { exact: true });
  for (const what of ["a agenda", "as conversas", "as contas a receber", "as contas a pagar", "as tarefas"]) {
    await expect(notSeen(what)).toHaveCount(1);
    await expect(notSeen(what)).toBeVisible();
  }
  const banner = main.getByRole("status", { name: "Disponibilidade dos indicadores" });
  await expect(banner).toContainText("Você não tem acesso a algumas áreas");
  for (const area of ["Agenda", "Atendimento", "Financeiro", "Tarefas"]) await expect(banner).toContainText(area);
  await expect(main.getByRole("link", { name: "Ver agenda" })).toHaveCount(0);
  await notSeen("a agenda").scrollIntoViewIfNeeded();
  await shot(conferente, info, "inicio-sem-agenda", true);

  await openRoute(dono.page, "/dashboard");
  const owner = dono.page.locator("main");
  await expect(owner.getByRole("link", { name: "Ver agenda" })).toBeVisible();
  await expect(owner.getByText(/Você não (?:vê|tem acesso)/u)).toHaveCount(0);
  await closePeople([conferente, dono], info, company);
});

test("J2-D14: Primeiros passos só oferece o que a pessoa pode fazer", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-missoes", info, ["conferente"]);
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "conferente", "Só estoque", [{ resource: "inventory", actions: ["view"] }]);
  const actions = ["Completar dados", "Cadastrar cliente", "Conectar WhatsApp"];

  // A dona vê as três: prova que a empresa tem as missões e que o teste não passa por elas não existirem.
  await openRoute(dono.page, "/dashboard");
  const steps = dono.page.getByRole("region", { name: "Primeiros passos" });
  for (const name of actions) await expect(steps.getByRole("link", { name, exact: true })).toBeVisible();

  const conferente = await openPerson(browser, info, company, "conferente");
  const answered = conferente.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/onboarding/missions" && response.status() === 200);
  await openRoute(conferente.page, "/dashboard");
  // O servidor também não manda missão nenhuma (não é só a tela que esconde).
  expect(((await (await answered).json()) as { data: { missions: unknown[]; total: number } }).data).toMatchObject({ missions: [], total: 0 });
  await expect(conferente.page.getByRole("heading", { name: "Visão geral" })).toBeVisible();
  await conferente.page.waitForLoadState("networkidle");
  // Quem só vê estoque não cadastra, não configura e não convida: o painel some e nenhum botão de missão sobra em outro bloco.
  await expect(conferente.page.getByRole("region", { name: "Primeiros passos" })).toHaveCount(0);
  for (const name of actions) await expect(conferente.page.locator("main").getByRole("link", { name, exact: true })).toHaveCount(0);
  await shot(conferente, info, "inicio-missoes-so-estoque", true);

  // J2-D15: em Configurações a mesma pessoa lê por que não há missão para ela.
  const panel = await openSteps(conferente);
  await expect(panel).toContainText("Os primeiros passos da empresa ficam com quem pode cadastrar e configurar. O seu perfil não tem nenhum para fazer.");
  await expect(panel.getByRole("link")).toHaveCount(0);
  await expect(panel.getByRole("button")).toHaveCount(0);
  await expect(panel.getByRole("progressbar")).toHaveCount(0);
  await shot(conferente, info, "configuracoes-primeiros-passos-so-estoque", true);
  await closePeople([conferente, dono], info, company);
});

type Missions = { missions: Array<{ id: string; status: "feita" | "a_fazer" | "dispensada" }>; done: number; total: number };
async function missionsOf(page: Page): Promise<Missions> {
  const answer = await api<Missions>(page, "GET", "/api/onboarding/missions");
  expect(answer.status, JSON.stringify(answer.error)).toBe(200);
  return answer.data;
}

/** Chega pelo menu de Configurações (no celular, pelo seletor de seções), como a pessoa faz. */
async function openSteps(person: Person) {
  const { page } = person;
  await openRoute(page, "/dashboard/configuracoes");
  if (person.phone) {
    await page.getByRole("combobox", { name: "Escolher seção de configurações" }).click();
    await page.getByRole("option", { name: "Primeiros passos", exact: true }).click();
  } else {
    await page.getByRole("complementary", { name: "Central de configurações" }).getByRole("region", { name: "Minha conta", exact: true })
      .getByRole("button", { name: "Primeiros passos", exact: true }).click();
  }
  await expect(page).toHaveURL(/\/dashboard\/configuracoes\?section=primeiros-passos$/u);
  const panel = page.getByRole("region", { name: "Primeiros passos", exact: true });
  await expect(panel.getByRole("heading", { name: "Primeiros passos" })).toBeVisible();
  return panel;
}

test("J2-D15: Configurações mostra os Primeiros passos, e o que foi dispensado volta", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-passos", info);
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  const branch = await api(page, "PATCH", `/api/companies/${company.companyId}/settings`, { businessBranch: "comercio" });
  expect(branch.status, JSON.stringify(branch.error)).toBe(200);
  const start = await missionsOf(page);
  // Empresa nova: nada feito nem dispensado, apesar do que o sistema cria sozinho (J2-D17).
  expect(start.missions.filter((mission) => mission.status !== "a_fazer")).toEqual([]);
  const total = start.missions.length;
  expect(total).toBeGreaterThan(5);
  let panel = await openSteps(dono);

  await test.step("dona: missões do ramo com o progresso", async () => {
    await expect(panel.getByText(`0 de ${total}`, { exact: true })).toBeVisible();
    await expect(panel.getByRole("progressbar", { name: "Progresso dos primeiros passos" })).toHaveAttribute("aria-valuemax", String(total));
    await expect(panel.getByRole("list", { name: "Missões" }).getByRole("listitem")).toHaveCount(total);
    for (const name of ["Completar dados", "Cadastrar cliente", "Cadastrar produto"]) await expect(panel.getByRole("link", { name, exact: true })).toBeVisible();
    await shot(dono, info, "configuracoes-primeiros-passos-dona", true);
  });

  await test.step("todas dispensadas: o Início fica sem o painel e Configurações traz uma de volta", async () => {
    const dismiss = panel.getByRole("button", { name: /^Dispensar: /u });
    for (let left = total; left > 0; left -= 1) {
      await expect(dismiss).toHaveCount(left);
      await dismiss.first().click();
    }
    await expect(dismiss).toHaveCount(0);
    await expect(panel).toContainText("Todos os primeiros passos foram dispensados.");
    await expect(panel.getByRole("progressbar")).toHaveCount(0);
    await openRoute(page, "/dashboard");
    await expect(page.getByRole("heading", { name: "Visão geral" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("region", { name: "Primeiros passos", exact: true })).toHaveCount(0);

    panel = await openSteps(dono);
    await panel.getByRole("button", { name: `Mostrar dispensadas (${total})`, exact: true }).click();
    await expect(panel.getByRole("list", { name: "Missões dispensadas" }).getByRole("listitem")).toHaveCount(total);
    await shot(dono, info, "configuracoes-primeiros-passos-dispensadas", true);
    await panel.getByRole("button", { name: "Trazer de volta: Cadastre seu primeiro cliente", exact: true }).click();
    await expect(panel.getByRole("link", { name: "Cadastrar cliente", exact: true })).toBeVisible();
    await expect(panel.getByText("0 de 1", { exact: true })).toBeVisible();
    // Gravou no servidor, não só na tela.
    expect((await missionsOf(page)).missions.filter((mission) => mission.status === "a_fazer").map((mission) => mission.id)).toEqual(["primeiro_cliente"]);
  });

  await test.step("o que sobrou foi feito: Tudo pronto, e as dispensadas continuam ao alcance", async () => {
    await seed(probe, company, "principal");
    const now = await missionsOf(page);
    expect(now.missions.find((mission) => mission.id === "primeiro_cliente")?.status).toBe("feita");
    expect(now.done).toBe(now.total);
    const dismissed = now.missions.filter((mission) => mission.status === "dispensada").length;
    expect(dismissed).toBeGreaterThan(0);
    panel = await openSteps(dono);
    await expect(panel).toContainText("Tudo pronto! Você concluiu os primeiros passos.");
    await expect(panel.getByText(`${now.done} de ${now.total}`, { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: `Mostrar dispensadas (${dismissed})`, exact: true })).toBeVisible();
    await shot(dono, info, "configuracoes-primeiros-passos-tudo-pronto", true);
  });
  await closePeople([dono], info, company);
});

test("J2-D15: sem poder editar configurações, vê a dispensada mas não dispensa nem traz de volta", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-passos-sem", info, ["conferente"]);
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "conferente", "Só cadastro de clientes", [{ resource: "customers", actions: ["view", "create"] }]);
  const conferente = await openPerson(browser, info, company, "conferente");
  let panel = await openSteps(conferente);
  await expect(panel.getByText("0 de 1", { exact: true })).toBeVisible();
  await expect(panel.getByRole("link")).toHaveCount(1);
  await expect(panel.getByRole("link", { name: "Cadastrar cliente", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /^Dispensar: /u })).toHaveCount(0);

  const owner = await openSteps(dono);
  await owner.getByRole("button", { name: "Dispensar: Cadastre seu primeiro cliente", exact: true }).click();
  await expect(owner.getByRole("button", { name: "Mostrar dispensadas (1)", exact: true })).toBeVisible();

  panel = await openSteps(conferente);
  await expect(panel).toContainText("Todos os primeiros passos foram dispensados.");
  await panel.getByRole("button", { name: "Mostrar dispensadas (1)", exact: true }).click();
  await expect(panel.getByRole("list", { name: "Missões dispensadas" })).toContainText("Cadastre seu primeiro cliente");
  await expect(panel.getByRole("button", { name: /^Trazer de volta/u })).toHaveCount(0);
  await closePeople([conferente, dono], info, company);
});

test("J2-D17: empresa nova não começa com a conta do banco marcada como feita", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-passo-banco", info);
  const dono = await openPerson(browser, info, company, "dono");
  const branch = await api(dono.page, "PATCH", `/api/companies/${company.companyId}/settings`, { businessBranch: "comercio" });
  expect(branch.status, JSON.stringify(branch.error)).toBe(200);
  // A única conta é o "Caixa da empresa" que o próprio sistema cria: ninguém cadastrou conta de banco.
  expect(await dbSelect(probe, company, "SELECT kind, created_by LIKE 'sistema:%' AS do_sistema FROM public.fin_bank_accounts")).toEqual([{ kind: "caixa", do_sistema: true }]);
  const mission = (await openSteps(dono)).getByRole("list", { name: "Missões" }).getByRole("listitem").filter({ hasText: "Cadastre sua conta do banco" });
  await mission.scrollIntoViewIfNeeded();
  await shot(dono, info, "primeiros-passos-conta-do-banco");
  await expect(mission.getByRole("link", { name: "Cadastrar conta", exact: true })).toBeVisible();
  await expect(mission.getByText("Feito", { exact: true })).toHaveCount(0);
  await closePeople([dono], info, company);
});
