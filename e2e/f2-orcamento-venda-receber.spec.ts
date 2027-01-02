import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F2_ENABLED,
  F2_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  brlToCents,
  checkCredit,
  companyFor,
  createCustomerByCnpj,
  formatCents,
  login,
  openCustomer,
  openRoute,
  readRun,
  saveEvidence,
  setupSalespersonAndRule,
  startTrace,
  stopTrace,
  watchScreenErrors,
  type F2Company,
} from "./helpers/f2-aceite";

/**
 * F2-J2 passo 1 — critério de pronto (E2E-02 e E2E-03 sem estoque), tudo local e de verdade.
 *
 * Dona A cadastra o cliente pelo CNPJ (stub da F1), consulta o crédito (confirma o custo; o
 * simulador da Serasa aprova), cadastra um produto com variação e um serviço, liga o vendedor ao
 * usuário e cria a regra de comissão (10 %, base recebimento); faz o ORÇAMENTO com os dois itens,
 * 10 % de desconto e frete, em 3 parcelas; gera o link; o cliente abre o link num contexto anônimo e
 * aprova; a dona converte em venda com 1 clique (clique duplo). Confere: uma venda só; a ficha do
 * cliente com a venda e as 3 parcelas a receber; o Financeiro com 3 títulos "Venda nº N · parcela k/3"
 * que somam o total ao centavo e com valor travado; o relatório com o mesmo total, as contas a receber
 * batendo ao centavo e a linha do vendedor; a comissão prevista em Comissões; a baixa de uma parcela
 * libera um terço da comissão; cancelar a venda é recusado com a mensagem de parcela paga.
 *
 * Valores: 2 × camiseta (R$ 100,00) + 1 × instalação (R$ 50,00) = R$ 250,00; desconto 10 % =
 * R$ 25,00; frete R$ 15,00; total R$ 240,00 = 3 × R$ 80,00. Comissão 10 % da base sem frete
 * (R$ 225,00) = R$ 22,50; cada parcela recebida libera R$ 7,50.
 */
const TOTAL_CENTS = 24_000;
const PARCELA_CENTS = 8_000;
const COMISSAO_CENTS = 2_250;
const TERCO_COMISSAO_CENTS = 750;

test.describe("F2-J2 orçamento → venda → conta a receber", () => {
  test.skip(!F2_ENABLED, F2_SKIP_REASON);

  test("cliente por CNPJ, crédito, orçamento aprovado pelo link, venda em 1 clique, Financeiro, relatório e comissão", async ({ page, context, browser, isMobile }, testInfo) => {
    const company = companyFor("orcamento", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("cliente pelo CNPJ e consulta de crédito (simulador aprova)", async () => {
      await createCustomerByCnpj(page);
      await checkCredit(page);
    });

    await test.step("produto com variação e serviço", async () => {
      await createProductWithVariants(page);
      await stockEntryForVariants(page);
      await createService(page);
    });

    await test.step("vendedor ligado ao usuário e regra de comissão 10 % (recebimento)", async () => {
      await setupSalespersonAndRule(page, [company.users.vendedor], { percent: "10", base: "recebimento", salesperson: company.users.vendedor.name });
    });

    let quoteNumber = "";
    await test.step("orçamento com os dois itens, 10 % de desconto, frete e 3 parcelas", async () => {
      quoteNumber = await createQuote(page, company, isMobile);
    });

    let link = "";
    await test.step("enviar por link", async () => {
      link = await generateLink(page, quoteNumber);
    });

    await test.step("cliente abre o link num contexto anônimo e aprova", async () => {
      const anon = await browser.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block", viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
      const anonBlocked = await blockExternalNetwork(anon);
      const publicPage = await anon.newPage();
      await publicPage.goto(link);
      await expect(publicPage.getByRole("heading", { level: 1, name: `Orçamento nº ${quoteNumber}` })).toBeVisible();
      await expect(publicPage.getByText(formatCents(TOTAL_CENTS)).first()).toBeVisible();
      await publicPage.getByRole("button", { name: "Aprovar orçamento" }).click();
      const form = publicPage.getByRole("form", { name: "Aprovar orçamento" });
      await form.getByLabel(/Seu nome/u).fill("Compras do Cliente");
      await form.getByRole("button", { name: "Confirmar aprovação" }).click();
      await expect(publicPage.getByText("Obrigado! O orçamento foi aprovado.")).toBeVisible();
      await anon.close();
      expect(anonBlocked, "página pública sem pedido para fora").toEqual([]);
    });

    let saleNumber = "";
    await test.step("converter em venda com 1 clique (clique duplo)", async () => {
      saleNumber = await convertQuote(page, quoteNumber);
    });

    await test.step("existe UMA venda", async () => {
      await openRoute(page, "/dashboard/vendas?aba=vendas");
      const vendas = salesList(page, isMobile, "Vendas");
      await expect(vendas.getByText(/CLIENTE APROVADO|Cliente Aprovado/u)).toHaveCount(1);
    });

    await test.step("ficha do cliente: a venda e 3 parcelas a receber", async () => {
      await openCustomer(page);
      const ficha = page.getByRole("dialog", { name: /CLIENTE APROVADO/u });
      await ficha.getByRole("tab", { name: "Vendas" }).click();
      await expect(ficha.getByRole("tabpanel")).toContainText(`nº ${saleNumber}`);
      await ficha.getByRole("tab", { name: "Financeiro" }).click();
      for (const k of [1, 2, 3]) await expect(ficha.getByRole("tabpanel")).toContainText(`Venda nº ${saleNumber} · parcela ${k}/3`);
      await ficha.getByRole("button", { name: "Fechar" }).first().click();
    });

    await test.step("Financeiro: 3 títulos que somam o total ao centavo, com valor travado", async () => {
      const rows = await receivableRows(page, isMobile, saleNumber);
      let sum = 0;
      for (const row of rows) sum += brlToCents(await row.innerText());
      expect(sum).toBe(TOTAL_CENTS);
      await openReceivableEditor(page, isMobile, saleNumber, 1);
      const dialog = page.getByRole("dialog", { name: "Editar lançamento" });
      await expect(dialog.getByText(`Este título veio da Venda nº ${saleNumber}. Altere pela venda.`)).toBeVisible();
      await expect(dialog.getByLabel("Valor (R$)")).toBeDisabled();
      await dialog.getByRole("button", { name: /Cancelar|Fechar/u }).first().click();
    });

    await test.step("relatório: mesmo total, contas a receber batem ao centavo e a linha do vendedor", async () => {
      await openRoute(page, "/dashboard/relatorios");
      const section = page.getByRole("region", { name: "Vendas", exact: true }); // exato: "Funil de vendas" também contém "vendas"
      await expect(section.getByRole("group", { name: "Valor líquido" })).toContainText(formatCents(TOTAL_CENTS));
      await expect(section.getByText("Vendas e contas a receber batem ao centavo.")).toBeVisible();
      await expect(section.getByRole("alert")).toHaveCount(0);
      await section.getByLabel("Agrupar por").selectOption("vendedor");
      const porVendedor = isMobile ? section : section.getByRole("table", { name: "Vendas por vendedor" });
      await expect(porVendedor.getByText(company.users.vendedor.name).first()).toBeVisible();
      await expect(porVendedor).toContainText(formatCents(TOTAL_CENTS));
    });

    await test.step("Comissões: prevista; baixa de uma parcela libera um terço", async () => {
      await openRoute(page, "/dashboard/comissoes");
      const comissoes = commissionsList(page, isMobile);
      await expect(comissoes.getByText(`Venda nº ${saleNumber}`).first()).toBeVisible();
      await expect(comissoes).toContainText("Base: recebimento");
      // Uma linha por item da venda: 10 % de R$ 180,00 + 10 % de R$ 45,00.
      expect(await commissionTotals(comissoes, saleNumber)).toEqual({ comissao: COMISSAO_CENTS, liberada: 0 });

      await markReceivablePaid(page, isMobile, saleNumber, 1);

      await openRoute(page, "/dashboard/comissoes");
      const depois = commissionsList(page, isMobile);
      await expect(depois.getByText(`Venda nº ${saleNumber}`).first()).toBeVisible();
      await expect.poll(() => commissionTotals(depois, saleNumber)).toEqual({ comissao: COMISSAO_CENTS, liberada: TERCO_COMISSAO_CENTS });
    });

    await test.step("cancelar a venda é recusado: há parcela paga", async () => {
      await openRoute(page, `/dashboard/vendas?aba=vendas`);
      await salesList(page, isMobile, "Vendas").getByText(/CLIENTE APROVADO|Cliente Aprovado/u).first().click();
      const sale = page.getByRole("dialog", { name: `Venda nº ${saleNumber}` });
      await sale.getByRole("button", { name: "Cancelar venda" }).click();
      const confirm = page.getByRole("alertdialog", { name: `Cancelar a venda nº ${saleNumber}?` });
      await confirm.getByLabel("Motivo do cancelamento").fill("Cliente desistiu");
      await confirm.getByRole("button", { name: "Cancelar venda" }).click();
      await expect(sale.getByRole("alert")).toContainText("Há parcela recebida. Estorne o recebimento no Financeiro primeiro.");
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    const summary = { projeto: testInfo.project.name, orcamento: quoteNumber, venda: saleNumber, totalCentavos: TOTAL_CENTS, errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] };
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "orcamento-venda-receber", [trace, ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});

async function createProductWithVariants(page: Page) {
  await openRoute(page, "/dashboard/produtos");
  await page.getByRole("button", { name: "Novo produto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Novo produto" });
  await dialog.getByText("Com variação", { exact: true }).click();
  await dialog.getByLabel(/^Nome/u).first().fill("Camiseta J2");
  await dialog.getByLabel(/^Código \(SKU\)/u).first().fill("CAM-J2");
  await dialog.getByLabel(/^Preço de venda/u).first().fill("100,00");
  await dialog.getByRole("button", { name: "Adicionar atributo" }).click();
  await dialog.getByLabel("Nome do atributo 1").fill("Tamanho");
  await dialog.getByLabel("Valores de Tamanho").fill("P, M");
  await dialog.getByLabel("Valores de Tamanho").press("Tab");
  await expect(dialog.getByRole("list", { name: "Variações" }).getByRole("listitem")).toHaveCount(2);
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Junção F5 onda 3 (B8): a venda de Vendas baixa o estoque pelo razão — sem saldo, converter o orçamento em venda seria
 * recusado (409 INVENTORY_INSUFFICIENT_STOCK). A camiseta entra no estoque (5 unidades de cada variação, com custo) pela API
 * do razão v2 (`POST /api/inventory/v2/movements`), no depósito padrão de venda sem unidade (criado aqui se a empresa da
 * execução ainda não tem nenhum). A tela de entrada de estoque é da F5-F2; quando existir, este passo passa a ser pela tela.
 */
async function stockEntryForVariants(page: Page) {
  const { apiUrl } = readRun();
  const waiting = page.waitForRequest((request) => request.url().startsWith(`${apiUrl}/api/`) && Boolean(request.headers().authorization));
  await page.reload();
  const sent = (await waiting).headers();
  const headers = { authorization: sent.authorization!, ...(sent["x-tenant-id"] ? { "x-tenant-id": sent["x-tenant-id"] } : {}) };
  const getJson = async (path: string) => {
    const response = await page.request.get(`${apiUrl}${path}`, { headers });
    expect(response.status(), path).toBe(200);
    return (await response.json()) as { data: Record<string, unknown> };
  };
  const postJson = async (path: string, data: Record<string, unknown>) => {
    const response = await page.request.post(`${apiUrl}${path}`, { headers, data });
    expect([200, 201], `${path}: ${await response.text()}`).toContain(response.status());
    return (await response.json()) as { data: Record<string, unknown> };
  };
  const listed = (await getJson(`/api/catalog/items?q=${encodeURIComponent("Camiseta J2")}`)).data.items as Array<{ id: string; name: string }>;
  const shirt = listed.find((item) => item.name === "Camiseta J2");
  expect(shirt, "Camiseta J2 no catálogo").toBeTruthy();
  const item = (await getJson(`/api/catalog/items/${shirt!.id}`)).data.item as { variants?: Array<{ id: string }> };
  expect(item.variants ?? []).toHaveLength(2);
  type Location = { id: string; businessUnitId: string | null; isDefaultForSales: boolean };
  let location = ((await getJson("/api/inventory/v2/locations")).data.items as Location[]).find((row) => row.businessUnitId === null && row.isDefaultForSales);
  if (!location) {
    const created = await postJson("/api/inventory/v2/locations", { idempotencyKey: `e2e-j2-deposito-${Date.now()}`, businessUnitId: null, name: "Depósito principal", code: "PRINCIPAL", isDefaultForSales: true });
    location = created.data.location as Location;
  }
  for (const [index, variant] of (item.variants ?? []).entries()) {
    await postJson("/api/inventory/v2/movements", {
      idempotencyKey: `e2e-j2-entrada-${index}-${shirt!.id}`, kind: "entry", productId: variant.id, locationId: location.id,
      qtyMilli: 5_000, valueCents: 25_000, reason: "Entrada SINTETICO do e2e (camiseta)",
    });
  }
}

async function createService(page: Page) {
  await page.getByRole("tab", { name: "Serviços" }).click();
  await page.getByRole("button", { name: "Novo produto", exact: true }).or(page.getByRole("button", { name: "Novo serviço", exact: true })).first().click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: /^Novo (produto|serviço)$/u }) });
  await dialog.getByText("Serviço", { exact: true }).click();
  await dialog.getByLabel(/^Nome/u).first().fill("Instalação J2");
  await dialog.getByLabel(/^Código \(SKU\)/u).first().fill("INST-J2");
  await dialog.getByLabel(/^Preço de venda/u).first().fill("50,00");
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function pickItem(form: Locator, index: number, search: string, name: RegExp) {
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel(`Item ${index}`, { exact: true }).fill(search);
  await form.getByRole("button", { name }).first().click();
}

async function createQuote(page: Page, company: F2Company, _isMobile: boolean): Promise<string> {
  await openRoute(page, "/dashboard/vendas/novo?novo=orcamento");
  const form = page.getByRole("form", { name: "Novo orçamento" });
  await form.getByLabel("Cliente *", { exact: true }).fill("Cliente Aprovado");
  await form.getByRole("button", { name: /CLIENTE APROVADO/u }).first().click();
  await form.getByLabel("Vendedor").selectOption({ label: company.users.vendedor.name });

  await pickItem(form, 1, "Camiseta", /Camiseta J2/u);
  await form.getByLabel("Variação do item 1").selectOption({ index: 1 });
  await form.getByLabel("Quantidade do item 1").fill("2");
  await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("100,00");
  await pickItem(form, 2, "Instala", /Instalação J2/u);
  await expect(form.getByLabel("Preço unitário do item 2")).toHaveValue("50,00");

  await form.getByLabel("Tipo do desconto").selectOption("percentual");
  await form.getByLabel("Desconto do documento").fill("10");
  await form.getByRole("textbox", { name: "Frete" }).fill("15,00");
  await form.getByText("Parcelado", { exact: true }).click();
  await form.getByLabel("Número de parcelas").fill("3");
  await expect(form.getByText(`Total: ${formatCents(TOTAL_CENTS)}`)).toBeVisible();

  await form.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(page).toHaveURL(/documento=/u);
  const panel = page.getByRole("dialog", { name: /^Orçamento nº \d+$/u });
  await expect(panel).toBeVisible();
  const title = await panel.getByRole("heading", { name: /^Orçamento nº \d+$/u }).first().innerText();
  return /nº (\d+)/u.exec(title)![1]!;
}

async function generateLink(page: Page, quoteNumber: string): Promise<string> {
  const panel = page.getByRole("dialog", { name: `Orçamento nº ${quoteNumber}` });
  await panel.getByRole("button", { name: /Enviar/u }).first().click();
  const dialog = page.getByRole("dialog", { name: `Enviar orçamento nº ${quoteNumber}` });
  await dialog.getByRole("button", { name: "Gerar link de aprovação" }).click();
  const field = dialog.getByLabel("Link do orçamento");
  await expect(field).toHaveValue(/\/orcamento\//u);
  const link = await field.inputValue();
  await dialog.getByRole("button", { name: /Fechar|Concluir/u }).first().click();
  return link;
}

async function convertQuote(page: Page, quoteNumber: string): Promise<string> {
  await openRoute(page, "/dashboard/vendas?aba=orcamentos");
  await page.getByText(/CLIENTE APROVADO|Cliente Aprovado/u).first().click();
  const panel = page.getByRole("dialog", { name: `Orçamento nº ${quoteNumber}` });
  await expect(panel).toContainText(/aprovado/iu);
  await panel.getByRole("button", { name: "Converter em venda" }).dblclick();
  const sale = page.getByRole("dialog", { name: /^Venda nº \d+$/u });
  await expect(sale).toBeVisible();
  const parcelas = sale.getByRole("list", { name: "Parcelas" });
  for (const k of [1, 2, 3]) await expect(parcelas).toContainText(`Parcela ${k}/3`);
  const title = await sale.getByRole("heading", { name: /^Venda nº \d+$/u }).first().innerText();
  return /nº (\d+)/u.exec(title)![1]!;
}

function salesList(page: Page, isMobile: boolean, name: string): Locator {
  return isMobile ? page.getByRole("list", { name }) : page.getByRole("table", { name });
}

/** Soma, nas linhas da venda, a comissão e o liberado (os dois valores em reais de cada linha, nessa ordem). */
async function commissionTotals(container: Locator, saleNumber: string): Promise<{ comissao: number; liberada: number }> {
  const rows = container.locator("tr, li").filter({ hasText: `Venda nº ${saleNumber}` });
  let comissao = 0;
  let liberada = 0;
  for (const text of await rows.allInnerTexts()) {
    const values = [...text.replace(/\u00a0/gu, " ").matchAll(/R\$\s*[\d.]+,\d{2}/gu)].map((match) => brlToCents(match[0]));
    comissao += values[0] ?? 0;
    liberada += values[1] ?? 0;
  }
  return { comissao, liberada };
}

function commissionsList(page: Page, isMobile: boolean): Locator {
  return isMobile ? page.getByRole("list", { name: "Comissões por venda" }) : page.getByRole("table", { name: "Comissões por venda" });
}

async function openReceivables(page: Page) {
  await openRoute(page, "/dashboard/financeiro");
  await page.getByRole("tab", { name: "A receber" }).click();
}

// F3-J3: o Financeiro passou ao domínio novo (F3-I1/C1/C6). O título da venda chama-se "Venda nº N" e a parcela
// aparece à parte ("Parcela k de 3"); não há mais menu "Ações": os botões ficam na linha (desktop) ou no cartão
// (celular), e "Marcar como pago" abre o diálogo da baixa, que pede a conta do pagamento.
function receivableRow(page: Page, isMobile: boolean, saleNumber: string, k: number): Locator {
  const base = isMobile ? page.getByTestId("finance-mobile-list").locator("article") : page.getByTestId("finance-desktop-table").getByRole("row");
  return base
    .filter({ has: page.getByRole("button", { name: `Abrir Venda nº ${saleNumber}`, exact: true }) })
    .filter({ hasText: `Parcela ${k} de 3` });
}

async function receivableRows(page: Page, isMobile: boolean, saleNumber: string): Promise<Locator[]> {
  await openReceivables(page);
  const rows: Locator[] = [];
  for (const k of [1, 2, 3]) {
    const row = receivableRow(page, isMobile, saleNumber, k);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(formatCents(PARCELA_CENTS));
    // Valor da parcela: no desktop, a coluna "Valor" (5ª); no celular, o valor no topo do cartão.
    rows.push(isMobile ? row.locator("p.tabular-nums").first() : row.getByRole("cell").nth(4));
  }
  return rows;
}

async function openReceivableEditor(page: Page, isMobile: boolean, saleNumber: string, k: number) {
  const row = receivableRow(page, isMobile, saleNumber, k);
  await row.getByRole("button", { name: isMobile ? "Editar" : `Editar Venda nº ${saleNumber}`, exact: true }).click();
}

/** A baixa pede a conta do pagamento: cria uma conta bancária simples (a pilha da F2 não semeia contas). */
async function ensureBankAccount(page: Page) {
  await openRoute(page, "/dashboard/bancos");
  if (await page.getByRole("region", { name: "Caixa da loja" }).count()) return;
  await page.getByRole("button", { name: "Nova conta" }).click();
  const panel = page.getByRole("dialog", { name: "Nova conta" });
  await panel.getByLabel("Nome da conta").fill("Caixa da loja");
  await panel.getByLabel("Saldo inicial").fill("0,00");
  await panel.getByRole("button", { name: "Salvar conta" }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole("region", { name: "Caixa da loja" })).toBeVisible();
}

async function markReceivablePaid(page: Page, isMobile: boolean, saleNumber: string, k: number) {
  await ensureBankAccount(page);
  await openReceivables(page);
  const row = receivableRow(page, isMobile, saleNumber, k);
  await row.getByRole("button", { name: isMobile ? "Marcar como pago" : `Marcar como pago Venda nº ${saleNumber}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Marcar como pago" });
  const conta = dialog.getByLabel("Conta do pagamento");
  const valor = await conta.locator("option", { hasText: "Caixa da loja" }).first().getAttribute("value");
  await conta.selectOption(valor ?? "");
  await dialog.getByRole("button", { name: "Marcar como pago" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText(/Paga/u);
  await expect(row).not.toContainText(/Aberta/u);
}

