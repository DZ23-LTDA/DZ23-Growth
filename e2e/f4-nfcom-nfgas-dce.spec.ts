import { expect, test, type Page } from "@playwright/test";

import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  control,
  dbSelect,
  issueRequests,
  openRoute,
  saveEvidence,
  selectByText,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
} from "./helpers/f4-aceite";
import { SETTINGS_PATH, connectSecrets, createDefaultRules, editRule, registerRegime } from "./helpers/f4-fiscal-setup";
import {
  configuredInEarlierRun, createCompanyParty, expectDialogClosed, expectNoModelWithoutEngine, fiscalTypeLabels, firstLogin, onboardCompanyByScreen, openFiscalModel,
  registerEstablishmentAt, syntheticCnpj,
} from "./helpers/f4-modelos";
import { SIMULATION_SEAL, ensureBankAccount, expectIssueRefused } from "./helpers/f4-notas";

/**
 * F4-M9 passo 2 — NFCom (telecom D, CNAE 61), NFGas (gás canalizado E, CNAE 3520) e DC-e (loja virtual F, CNAE 4791), cada empresa
 * SINTÉTICA com o cadastro inicial feito pelo próprio teste (CNPJ → CNAE → ramo), contra o simulador do open_notas_br:
 *   - D: contrato mensal → ciclo gerado pelo worker de contratos → perfil do serviço (cClass oficial) e assinante → "Ver prévia e
 *     emitir NFCom" → prévia do servidor → "Autorizada" com chave modelo 62;
 *   - E: unidade consumidora e medidor → leitura do medidor (leitura menor que a anterior é recusada) → ciclo → prévia da NFGas. JUNCAO-R27-W1:
 *     o emissor de verdade exige coordenada, banco e agência e histórico de consumo, que o DZ23 ainda não guarda: a emissão é recusada dizendo isso;
 *   - F: declaração de conteúdo → prévia → DC-e autorizada (chave 99) com o papel credenciado no simulador.
 */
const SP = { street: "Avenida Paulista", number: "1000", district: "Bela Vista", city: "São Paulo", uf: "SP", cityIbge: "3550308", postalCode: "01310100" };
const IE_SP_EMPRESA = "110042490114";
/** JUNCAO-R27-W1: o emissor só emite NFCom em MG, MS, MT e RS: a telecom do teste é de Porto Alegre. */
const RS = { street: "Rua dos Andradas", number: "1000", district: "Centro Historico", city: "Porto Alegre", uf: "RS", cityIbge: "4314902", postalCode: "90010000" };
const IE_RS_EMPRESA = "0962543217";
/** Regra SINTÉTICA da NFCom e da NFGas (CST 00, ICMS 25 %, PIS/COFINS cumulativo, cClassTrib 000001 com ind_nfcom/ind_nfgas), validada. */
const UTILITY_RULE = { "CST do ICMS": "00", "Alíquota de ICMS (%)": "25", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-SP 000000", "A partir de": "2026-12-01" };

async function setupCompany(page: Page, company: F4Company, suggestion: string, establishment: string, stateRegistration = IE_SP_EMPRESA, address = SP) {
  const entry = await firstLogin(page, user(company, "dono"));
  if (entry === "onboarding") await onboardCompanyByScreen(page, company, { suggestion });
  if (await configuredInEarlierRun(page, establishment)) return;
  await registerEstablishmentAt(page, { name: establishment, cnpj: company.cnpj, uf: address.uf, cityIbge: address.cityIbge, stateRegistration,
    street: address.street, number: address.number, district: address.district, postalCode: address.postalCode });
  await registerRegime(page, { regime: "lucro_presumido", from: "2026-01-01" });
  await createDefaultRules(page);
  await connectSecrets(page, company, { csc: false });
}

async function createService(page: Page, name: string, sku: string, price: string) {
  await openRoute(page, "/dashboard/produtos");
  await page.getByRole("button", { name: "Novo produto", exact: true }).click();
  const item = page.getByRole("dialog", { name: /^Novo (produto|serviço)$/u });
  await item.getByText("Serviço", { exact: true }).click();
  await item.getByLabel(/^Nome/u).first().fill(name);
  await item.getByLabel(/^Código \(SKU\)/u).first().fill(sku);
  await item.getByLabel(/^Preço de venda/u).first().fill(price);
  await item.getByRole("button", { name: "Salvar", exact: true }).click();
  await expectDialogClosed(item, `serviço ${name}`);
}

async function createMonthlyContract(page: Page, input: { customer: string; item: string; price: string; start: string; day: string; quantity?: string }) {
  await openRoute(page, "/dashboard/vendas/novo?novo=contrato");
  const form = page.getByRole("form", { name: "Nova venda recorrente" });
  await form.getByLabel("Cliente *", { exact: true }).fill(input.customer.split(" ")[0]!);
  await form.getByRole("button", { name: new RegExp(input.customer, "u") }).first().click();
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel("Item 1", { exact: true }).fill(input.item.split(" ")[0]!);
  await form.getByRole("button", { name: new RegExp(input.item, "u") }).first().click();
  await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue(input.price);
  if (input.quantity) await form.getByLabel("Quantidade do item 1").fill(input.quantity);
  await form.getByLabel("Frequência").selectOption("mensal");
  await form.getByLabel("Dia do vencimento").fill(input.day);
  await form.getByLabel("Início").fill(input.start);
  await form.getByText("Sem fim", { exact: true }).click();
  const activate = form.getByRole("checkbox", { name: /Ativar ao salvar/u });
  if (!(await activate.isChecked())) await activate.check();
  await form.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(page).toHaveURL(/contrato=/u);
  const panel = page.getByRole("dialog", { name: /^Contrato nº \d+$/u });
  await expect(panel).toContainText("Ativo");
  return /nº (\d+)/u.exec(await panel.getByRole("heading", { name: /^Contrato nº \d+$/u }).first().innerText())![1]!;
}

async function generateCycle(page: Page, company: F4Company, now: string) {
  const result = await control<{ code: number; ticks: Array<Record<string, unknown>>; tail: string[] }>(page, "/worker/contratos", { company: company.key, now });
  expect(result.code, `worker de contratos: ${result.tail.join(" | ").slice(0, 800)}`).toBe(0);
  const tick = result.ticks.find((line) => line.event === "contratos.tick");
  expect(tick, "rodada do worker de contratos").toMatchObject({ generated: 1, failures: 0 });
}

async function documentsOf(page: Page, company: F4Company, type: string) {
  return dbSelect<{ id: string; canonical_status: string; access_key: string | null }>(page, company,
    "SELECT id, canonical_status, access_key FROM public.fiscal_documents WHERE type = $1 ORDER BY created_at", [type]);
}

/** Prévia do ciclo (NFCom/NFGas). */
async function openCyclePreview(page: Page, model: "NFCom" | "NFGas", summary: Record<string, unknown>) {
  const cycles = page.getByRole("list", { name: "Ciclos do contrato" });
  await cycles.getByRole("button", { name: `Ver prévia e emitir ${model}` }).first().click();
  const preview = page.getByRole("dialog", { name: `Emitir ${model}` });
  await expect(preview.getByRole("button", { name: "Confirmar e emitir" }).or(preview.getByRole("button", { name: "Fechar" }))).toBeVisible({ timeout: 30_000 });
  summary[`previa${model}`] = (await preview.innerText()).split("\n").filter((line) => line.trim() !== "").slice(0, 30);
  await expect(preview).toContainText(SIMULATION_SEAL);
  return preview;
}

/** Confirma a prévia do ciclo; devolve a chave da nota autorizada. */
async function issueCycle(page: Page, model: "NFCom" | "NFGas", summary: Record<string, unknown>) {
  const preview = await openCyclePreview(page, model, summary);
  await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
  const progress = preview.getByRole("status", { name: "Situação da nota" });
  await expect(progress).toContainText("Autorizada", { timeout: 60_000 });
  const key = (await progress.locator("dd").first().innerText()).trim();
  await preview.getByRole("button", { name: "Fechar" }).click();
  return key;
}

async function finish(page: Page, context: import("@playwright/test").BrowserContext, testInfo: import("@playwright/test").TestInfo, company: F4Company,
  name: string, summary: Record<string, unknown>, screenErrors: string[], blocked: string[]) {
  await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
  const trace = await stopTrace(context, testInfo, "traco", company);
  Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
  const video = page.video();
  await page.close();
  await saveEvidence(testInfo, name, [trace, ...(video ? [await video.path()] : [])], summary);
  expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
  expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
}

test.describe("F4-M9 NFCom, NFGas e DC-e com o emissor próprio (simulador)", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("telecom D (CNAE 61): contrato mensal → ciclo → NFCom autorizada (modelo 62)", async ({ page, context }, testInfo) => {
    const company = companyFor("telecom", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };
    await setupCompany(page, company, "Telecomunicações", "Matriz Telecom SINTETICO", IE_RS_EMPRESA, RS);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("o ramo telecom põe a NFCom em aba; nenhum modelo sem motor", async () => {
      const labels = await fiscalTypeLabels(page);
      expect(labels.tabs[0]).toBe("Comunicação (NFCom)");
      await expectNoModelWithoutEngine(page, "Notas fiscais da telecom");
      summary.abas = labels;
    });

    await test.step("assinante, serviço com o perfil da NFCom (cClass oficial) e contrato mensal ativo", async () => {
      await createCompanyParty(page, { name: "Assinante SINTETICO RS", cnpj: syntheticCnpj("334445550001"), email: "assinante@sintetico.test", address: RS });
      await createService(page, "Link dedicado SINTETICO", "LINK-M9", "300,00");
      await openRoute(page, SETTINGS_PATH);
      await editRule(page, { rule: "Serviço de comunicação", fields: UTILITY_RULE });
      await page.getByRole("button", { name: /^Cadastrar o perfil de Link dedicado SINTETICO$/u }).click();
      const profile = page.getByRole("form", { name: "Perfil da NFCom de Link dedicado SINTETICO" });
      await profile.getByLabel("Classificação do item da NFCom (cClass)").fill("0801101");
      await profile.getByRole("button", { name: "Salvar perfil" }).click();
      await expect(page.locator("#perfis-nfcom")).toContainText("Perfil salvo: Link dedicado SINTETICO.");
      summary.contrato = await createMonthlyContract(page, { customer: "Assinante SINTETICO RS", item: "Link dedicado SINTETICO", price: "300,00", start: "2026-12-15", day: "15" });
      await openRoute(page, SETTINGS_PATH);
      await page.locator("#assinantes-nfcom").getByRole("button", { name: "Cadastrar assinante" }).click();
      const subscriber = page.getByRole("form", { name: "Assinante da NFCom" });
      await selectByText(subscriber.getByLabel("Contrato do assinante"), `Contrato nº ${String(summary.contrato)}`);
      await subscriber.getByLabel("Código do assinante").fill("ASS-0001");
      await subscriber.getByLabel("Município da instalação do serviço (IBGE)").fill(RS.cityIbge);
      await subscriber.getByRole("button", { name: "Salvar assinante" }).click();
      await expect(page.locator("#assinantes-nfcom")).toContainText("Assinante salvo:");
    });

    await test.step("o worker de contratos gera o ciclo de dezembro; a NFCom do ciclo sai autorizada", async () => {
      await generateCycle(page, company, "2026-12-15T15:00:00.000Z");
      await openFiscalModel(page, "Comunicação (NFCom)");
      const key = await issueCycle(page, "NFCom", summary);
      expect(key).toMatch(/^\d{44}$/u);
      expect(key.slice(20, 22)).toBe("62");
      const documents = await documentsOf(page, company, "nfcom");
      expect(documents.map((doc) => doc.canonical_status)).toEqual(["autorizada"]);
      expect((await issueRequests(page, company)).openNotas.filter((request) => request.path === "/v2/nfcom/documentos")).toHaveLength(1);
      summary.nfcom = { chave: key };
    });

    await finish(page, context, testInfo, company, "nfcom", summary, screenErrors, blocked);
  });

  test("gás canalizado E (CNAE 3520): unidade e medidor → leitura (menor é recusada) → ciclo → prévia da NFGas; a emissão é recusada dizendo o que falta", async ({ page, context }, testInfo) => {
    const company = companyFor("gas", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };
    await setupCompany(page, company, "Gás canalizado", "Matriz Gás SINTETICO");
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("o ramo gás canalizado põe a NFGas em aba; nenhum modelo sem motor", async () => {
      const labels = await fiscalTypeLabels(page);
      expect(labels.tabs[0]).toBe("Gás (NFGas)");
      await expectNoModelWithoutEngine(page, "Notas fiscais do gás");
      summary.abas = labels;
    });

    await test.step("consumidor, serviço do gás, contrato mensal ativo e a unidade consumidora com o medidor", async () => {
      await createCompanyParty(page, { name: "Consumidor Gas SINTETICO", cnpj: syntheticCnpj("445556660001"), email: "consumidor@sintetico.test", address: SP });
      // O gás é mercadoria: produto com NCM e a origem que a NFGas exige (det.imposto.orig).
      await openRoute(page, "/dashboard/produtos");
      await page.getByRole("button", { name: "Novo produto", exact: true }).click();
      const product = page.getByRole("dialog", { name: "Novo produto" });
      await product.getByLabel(/^Nome/u).first().fill("Fornecimento de gas SINTETICO");
      await product.getByLabel(/^Código \(SKU\)/u).first().fill("GAS-M9");
      await product.getByLabel(/^Preço de venda/u).first().fill("8,50");
      await product.getByLabel("NCM", { exact: true }).fill("27112100");
      await product.getByLabel("Origem da mercadoria").selectOption("0");
      await product.getByRole("button", { name: "Salvar", exact: true }).click();
      await expectDialogClosed(product, "produto do gás");
      // 30 m³ por ciclo: a quantidade faturada tem de ser o consumo medido (atual − anterior), que o servidor confere na prévia.
      summary.contrato = await createMonthlyContract(page, { customer: "Consumidor Gas SINTETICO", item: "Fornecimento de gas SINTETICO", price: "8,50", start: "2026-12-15", day: "15", quantity: "30" });
      await openRoute(page, SETTINGS_PATH);
      await editRule(page, { rule: "Fornecimento de gás", fields: UTILITY_RULE });
      const section = page.locator("#unidades-gas");
      await section.getByRole("button", { name: "Cadastrar unidade" }).click();
      const unit = page.getByRole("form", { name: "Unidade consumidora de gás" });
      await selectByText(unit.getByLabel("Contrato da unidade"), `Contrato nº ${String(summary.contrato)}`);
      await selectByText(unit.getByLabel("Produto do gás (mercadoria)"), "Fornecimento de gas SINTETICO");
      await unit.getByLabel("Código da unidade").fill("UC-0001");
      await unit.getByLabel("Município da instalação (IBGE)").fill(SP.cityIbge);
      await unit.getByLabel("Classificação do item (cClass)").fill("0100101");
      await unit.getByLabel("Tipo do medidor").selectOption({ index: 1 });
      await unit.getByLabel("Número de série do medidor").fill("MED-SINT-01");
      await unit.getByRole("button", { name: "Salvar unidade" }).click();
      await expect(section).toContainText("Unidade salva: UC-0001.");
    });

    await test.step("leitura do medidor: a menor que a anterior é recusada pelo servidor; a certa grava o consumo", async () => {
      await openFiscalModel(page, "Gás (NFGas)");
      const card = page.getByRole("region", { name: "Unidade UC-0001" });
      await card.getByRole("button", { name: "Lançar leitura" }).click();
      const dialog = page.getByRole("dialog", { name: "Lançar leitura do medidor" });
      const fill = async (previous: string, current: string) => {
        await dialog.getByLabel("Data da leitura anterior").fill("2026-11-15");
        await dialog.getByLabel("Leitura anterior", { exact: true }).fill(previous);
        await dialog.getByLabel("Data da leitura", { exact: true }).fill("2026-12-15");
        await dialog.getByLabel("Leitura atual").fill(current);
        await dialog.getByLabel("Próxima leitura prevista").fill("2027-01-15");
        await dialog.getByRole("button", { name: "Registrar leitura" }).click();
      };
      await fill("1250", "1200");
      await expect(dialog.getByRole("alert").first()).toBeVisible();
      summary.leituraMenor = await dialog.getByRole("alert").first().innerText();
      await fill("1250", "1280");
      await expect(dialog.getByRole("status")).toContainText("Leitura registrada.");
      summary.leitura = await dialog.getByRole("status").innerText();
      await dialog.getByRole("button", { name: "Fechar" }).first().click();
      await expect(card.getByRole("list", { name: "Leituras do medidor" })).toContainText("consumo");
    });

    await test.step("o worker de contratos gera o ciclo de dezembro; a prévia calcula e a emissão diz o que o DZ23 ainda não guarda (JUNCAO-R27-W1, exigido pelo emissor de verdade)", async () => {
      await generateCycle(page, company, "2026-12-15T15:00:00.000Z");
      // A fatura da NFGas leva a linha digitável da cobrança do ciclo (gFat/codBarras): a dona gera o boleto em Cobranças.
      await ensureBankAccount(page);
      await openRoute(page, "/dashboard/cobrancas");
      await page.getByRole("button", { name: "Nova cobrança" }).first().click();
      const charge = page.getByRole("dialog", { name: "Cobrar" });
      await charge.locator("label").filter({ hasText: /Consumidor Gas SINTETICO|Venda nº/u }).first().click();
      await charge.locator("label").filter({ has: page.getByText(/^Boleto/u) }).first().click();
      await charge.getByRole("button", { name: "Gerar cobrança" }).click();
      await expect(charge.getByText("Cobrança gerada")).toBeVisible({ timeout: 30_000 });
      await charge.getByRole("button", { name: "Pronto" }).click();
      await openFiscalModel(page, "Gás (NFGas)");
      const preview = await openCyclePreview(page, "NFGas", summary);
      const refusal = await expectIssueRefused(page, company, preview, /coordenada da unidade consumidora/u);
      expect(refusal).toContain("banco e a agência");
      expect((await documentsOf(page, company, "nfgas")).filter((doc) => doc.canonical_status === "autorizada")).toEqual([]);
      summary.nfgas = { naoSaiu: refusal };
    });

    await finish(page, context, testInfo, company, "nfgas", summary, screenErrors, blocked);
  });

  test("loja virtual F (CNAE 4791): declaração de conteúdo → prévia → DC-e autorizada (modelo 99) com o papel credenciado", async ({ page, context }, testInfo) => {
    const company = companyFor("lojavirtual", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };
    // A DC-e é de quem NÃO é contribuinte do ICMS (Manual DC-e, Anexo I, C02-30): a loja virtual F não tem inscrição estadual.
    await setupCompany(page, company, "Loja virtual", "Matriz Loja SINTETICO", "ISENTO");
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("a DC-e fica em Mais tipos (nunca aba); nenhum modelo sem motor", async () => {
      const labels = await fiscalTypeLabels(page);
      expect(labels.tabs).not.toContain("DC-e");
      expect(labels.more).toContain("DC-e");
      await expectNoModelWithoutEngine(page, "Notas fiscais da loja virtual");
      summary.abas = labels;
    });

    await test.step("declaração de conteúdo (emissão própria) → prévia → DC-e autorizada", async () => {
      await createCompanyParty(page, { name: "Comprador SINTETICO SP", cnpj: syntheticCnpj("556667770001"), email: "comprador@sintetico.test", address: SP });
      await openFiscalModel(page, "DC-e");
      await page.getByRole("button", { name: "Nova declaração" }).first().click();
      const form = page.getByRole("form", { name: "Declaração de conteúdo" });
      await form.getByLabel("Quem assina a DC-e").selectOption("proprio");
      await selectByText(form.getByLabel("Destinatário"), "Comprador SINTETICO SP");
      await form.getByLabel("Descrição do item 1").fill("Livro usado SINTETICO");
      await form.getByLabel("Quantidade do item 1").fill("2");
      await form.getByLabel("Valor unitário do item 1 (R$)").fill("35,00");
      // JUNCAO-R27-W1: o contrato do emissor exige o NCM (2 ou 8 dígitos).
      await form.getByLabel(/^NCM do item 1/u).fill("49019900");
      await form.getByLabel("Transporte").selectOption("correios");
      await page.getByRole("button", { name: "Salvar declaração" }).click();
      await expect(page.getByText("Declaração salva. Abra a prévia para conferir e emitir a DC-e.")).toBeVisible();
      await page.getByRole("list", { name: "Declarações de conteúdo" }).getByRole("button", { name: "Prévia e emitir DC-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir DC-e" });
      await expect(preview.getByRole("button", { name: "Confirmar e emitir" }).or(preview.getByRole("button", { name: "Fechar" }))).toBeVisible({ timeout: 30_000 });
      summary.previa = (await preview.innerText()).split("\n").filter((line) => line.trim() !== "").slice(0, 25);
      await expect(preview.getByRole("note", { name: "A DC-e não é nota fiscal" })).toBeVisible();
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      const progress = preview.getByRole("status", { name: "Situação da nota" });
      await expect(progress).toContainText("Autorizada", { timeout: 60_000 });
      const key = (await progress.locator("dd").first().innerText()).trim();
      expect(key).toMatch(/^\d{44}$/u);
      expect(key.slice(20, 22)).toBe("99");
      expect((await documentsOf(page, company, "dce")).map((doc) => doc.canonical_status)).toEqual(["autorizada"]);
      summary.dce = { chave: key };
      await preview.getByRole("button", { name: "Fechar" }).click();
    });

    await finish(page, context, testInfo, company, "dce", summary, screenErrors, blocked);
  });
});
