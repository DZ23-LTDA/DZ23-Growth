import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  dbSelect,
  forceProviderRule,
  issueRequests,
  openRoute,
  runFiscalWorker,
  saveEvidence,
  selectByText,
  setEmitterRntrc,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
} from "./helpers/f4-aceite";
import { SETTINGS_PATH, connectSecrets, createDefaultRules, editRule, registerRegime } from "./helpers/f4-fiscal-setup";
import {
  accessKey, configuredInEarlierRun, createCompanyParty, expectAddCompanyOffered, expectDialogClosed, expectNoModelWithoutEngine, fiscalTypeLabels, firstLogin,
  onboardCompanyByScreen, openFiscalModel, registerDriver, registerEstablishmentAt, registerTractor, rowWith, saveCarrierRntrc, syntheticCnpj,
} from "./helpers/f4-modelos";
import { SIMULATION_SEAL, downloadNoteFile, openNote, recordedFileSha, waitNoteStatus } from "./helpers/f4-notas";

/**
 * F4-M9 passo 1 — transportadora (empresa C, SINTÉTICA, CNAE 4930) contra o simulador do open_notas_br, tudo pela tela:
 *   - cadastro inicial pelo CNPJ (a base falsa devolve o CNAE 4930) → ramo "Serviços · Transporte de carga" → as abas de Notas
 *     fiscais começam por "Transporte (CT-e)" e "Manifestos (MDF-e)"; nenhum modelo sem motor em lugar nenhum;
 *   - frota (veículo de tração, dois condutores com o CPF só mascarado) e RNTRC do estabelecimento;
 *   - prestação GO→GO com duas NF-e → "Emitir CT-e" → prévia do SERVIDOR com o ICMS da regra SINTÉTICA (17 % de R$ 1.000,00 =
 *     R$ 170,00), IBS/CBS informativos e o selo de simulação → "Confirmar e emitir": com o emissor SEM declarar o RNTRC no cofre
 *     (FIX-O15, ONB-T29) a tela diz o que fazer e nada sai; com o emissor declarando → CT-e "Autorizada" (chave modelo 57) com o
 *     selo → DACTE baixado com o hash gravado;
 *   - prestação GO→SP → a prévia mostra a lacuna do ICMS interestadual e NÃO deixa emitir;
 *   - manifesto de carga própria → MDF-e autorizado (chave modelo 58) → DAMDFE baixado com o hash gravado;
 *   - manifesto de PRESTADOR com o CT-e autorizado → MDF-e autorizado → "Incluir condutor" (evento na linha do tempo) →
 *     "Encerrar" → "Encerrado" com protocolo;
 *   - referência com QUEDA no CT-e e no MDF-e → "Situação incerta" → reconsulta → autorizado, um só documento e um só pedido.
 */
const ESTABLISHMENT = "Matriz Goiânia SINTETICO";
const GOIANIA = "5208707";
const ANAPOLIS = "5201108";
const SAO_PAULO = "3550308";
const REMETENTE = "Remetente SINTETICO GO";
const DESTINATARIO = "Destinatario SINTETICO GO";
/** IE SINTÉTICA de GO com o dígito verificador (módulo 11, pesos 9..2). */
const IE_GO_EMPRESA = "109876547";
const IE_GO_REMETENTE = "101234562";
const ICMS_RULE = "Prestação de serviço de transporte";

async function transportDocuments(page: Page, company: F4Company, type: string) {
  return dbSelect<{ id: string; canonical_status: string; reference: string; origin_id: string; access_key: string | null }>(page, company,
    "SELECT id, canonical_status, reference, origin_id, access_key FROM public.fiscal_documents WHERE type = $1 ORDER BY created_at", [type]);
}

async function fillService(dialog: Locator, input: { cfop: string; endUf: string; endCity: string; value: string; keys: string[]; taker?: "remetente" | "destinatario" }) {
  await dialog.getByLabel("CFOP").fill(input.cfop);
  await dialog.getByLabel("UF de início").selectOption("GO");
  await dialog.getByLabel("Município de início (IBGE)").fill(GOIANIA);
  await dialog.getByLabel("UF de fim").selectOption(input.endUf);
  await dialog.getByLabel("Município de fim (IBGE)").fill(input.endCity);
  await dialog.getByLabel("Remetente").selectOption({ label: REMETENTE });
  await dialog.getByLabel("Destinatário").selectOption({ label: DESTINATARIO });
  await dialog.getByLabel("Quem paga o frete (tomador)").selectOption(input.taker ?? "remetente");
  await dialog.getByLabel("Valor do serviço (R$)").fill(input.value);
  await dialog.getByLabel("Valor a receber (R$)").fill(input.value);
  await dialog.getByLabel("Produto predominante").fill("Móveis SINTETICO");
  await dialog.getByLabel("Valor da carga (R$)").fill("20.000,00");
  await dialog.getByLabel("Peso bruto (kg)").fill("1500");
  await dialog.getByLabel("Chaves das NF-e transportadas (uma por linha)").fill(input.keys.join("\n"));
  await dialog.getByRole("button", { name: "Salvar prestação" }).click();
  await expectDialogClosed(dialog, "prestação de transporte");
}

async function newService(page: Page, input: Parameters<typeof fillService>[1]) {
  await openFiscalModel(page, "Transporte (CT-e)");
  await page.getByRole("button", { name: "Nova prestação" }).first().click();
  await fillService(page.getByRole("dialog", { name: "Nova prestação de transporte" }), input);
}

async function newOwnCargoManifest(page: Page, nfeKey: string) {
  await openFiscalModel(page, "Manifestos (MDF-e)");
  await page.getByRole("button", { name: "Novo manifesto" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Novo manifesto" });
  await dialog.getByLabel("Tipo de emissão").selectOption("carga_propria");
  await dialog.getByLabel("UF de início").selectOption("GO");
  await dialog.getByLabel("UF de fim").selectOption("GO");
  await dialog.getByLabel("Município de carregamento (IBGE)").fill(GOIANIA);
  await dialog.getByLabel("Município de descarga 1 (IBGE)").fill(ANAPOLIS);
  await dialog.getByLabel("Chaves das NF-e do município 1 (uma por linha)").fill(nfeKey);
  await dialog.getByLabel("Veículo de tração").selectOption({ label: "ABC1D23" });
  await dialog.getByRole("group", { name: "Condutores" }).getByText(/Condutor Um SINTETICO/u).click();
  await dialog.getByLabel("Valor da carga (R$)").fill("20.000,00");
  await dialog.getByLabel("Peso bruto").fill("1500");
  await dialog.getByRole("button", { name: "Salvar manifesto" }).click();
  await expectDialogClosed(dialog, "manifesto");
}

/** FIX-O15: manifesto de PRESTADOR de serviço (ETC) com o CT-e autorizado na descarga, contratante e seguro SINTÉTICOS. */
async function newProviderManifest(page: Page, cteKey: string) {
  await openFiscalModel(page, "Manifestos (MDF-e)");
  await page.getByRole("button", { name: "Novo manifesto" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Novo manifesto" });
  await dialog.getByLabel("Tipo de emissão").selectOption("prestador_servico");
  await dialog.getByLabel("Tipo de transportador").selectOption("etc");
  await dialog.getByLabel("UF de início").selectOption("GO");
  await dialog.getByLabel("UF de fim").selectOption("GO");
  await dialog.getByLabel("Município de carregamento (IBGE)").fill(GOIANIA);
  await dialog.getByLabel("Município de descarga 1 (IBGE)").fill(ANAPOLIS);
  await dialog.getByLabel("Chaves dos CT-e do município 1 (uma por linha)").fill(cteKey);
  await dialog.getByLabel("Veículo de tração").selectOption({ label: "ABC1D23" });
  await dialog.getByRole("group", { name: "Condutores" }).getByText(/Condutor Um SINTETICO/u).click();
  await dialog.getByLabel("Valor da carga (R$)").fill("20.000,00");
  await dialog.getByLabel("Peso bruto").fill("1500");
  await dialog.getByLabel("Contratante").selectOption({ label: REMETENTE });
  await dialog.getByLabel("Seguradora", { exact: true }).fill("Seguradora SINTETICA");
  await dialog.getByLabel("CNPJ da seguradora").fill(syntheticCnpj("334445550001"));
  await dialog.getByLabel("Número da apólice").fill("AP-0001");
  await dialog.getByLabel("Número da averbação").fill("AV-0001");
  await dialog.getByRole("button", { name: "Salvar manifesto" }).click();
  await expectDialogClosed(dialog, "manifesto de prestador");
}

/** Linha do manifesto de prestador (o de carga própria também é "GO → GO"). */
const providerManifestRow = (page: Page) =>
  page.getByRole("list", { name: "Manifestos de transporte" }).getByRole("listitem").filter({ hasText: "Prestador de serviço" }).first();

test.describe("F4-M9 transporte: CT-e e MDF-e com o emissor próprio (simulador)", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("transportadora C: frota, CT-e (sem e com o RNTRC declarado pelo emissor), DACTE, lacuna interestadual, MDF-e com o CT-e, condutor, encerramento e QUEDA", async ({ page, context }, testInfo) => {
    const company = companyFor("transporte", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };
    const entry = await firstLogin(page, user(company, "dono"));
    const remCnpj = syntheticCnpj("112223330001");
    const nfe = (number: number) => accessKey({ uf: "52", yymm: "2612", cnpj: remCnpj, model: "55", series: 1, number, code: 10_000_000 + number });

    if (entry === "onboarding") await onboardCompanyByScreen(page, company, { suggestion: "Transporte de carga" });
    if (!(await configuredInEarlierRun(page, ESTABLISHMENT))) {
      await registerEstablishmentAt(page, { name: ESTABLISHMENT, cnpj: company.cnpj, uf: "GO", cityIbge: GOIANIA, stateRegistration: IE_GO_EMPRESA,
        street: "Rua 1", number: "100", district: "Centro", postalCode: "74003010" });
      await registerRegime(page, { regime: "lucro_presumido", from: "2026-01-01" });
      await createDefaultRules(page);
      await connectSecrets(page, company, { csc: false });
    }
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("o ramo pelo CNAE 4930 põe CT-e e MDF-e em destaque; nenhum modelo sem motor; a dona pode adicionar empresa", async () => {
      await expectAddCompanyOffered(page);
      const labels = await fiscalTypeLabels(page);
      expect(labels.tabs.slice(0, 2)).toEqual(["Transporte (CT-e)", "Manifestos (MDF-e)"]);
      await expectNoModelWithoutEngine(page, "Notas fiscais da transportadora");
      summary.abas = labels;
    });

    await test.step("regra do transporte validada, RNTRC, veículo e condutores (CPF só mascarado)", async () => {
      await openRoute(page, SETTINGS_PATH);
      await editRule(page, { rule: ICMS_RULE, fields: { "CFOP dentro do estado": "5353", "CFOP para outro estado": "6353", "CST do ICMS": "00",
        "Alíquota de ICMS (%)": "17", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-GO 000000" } });
      await saveCarrierRntrc(page, "12345678");
      await registerTractor(page, { plate: "ABC1D23", tareKg: "8000", capacityKg: "30000", uf: "GO" });
      await registerDriver(page, { name: "Condutor Um SINTETICO", cpf: "52998224725" });
      await registerDriver(page, { name: "Condutor Dois SINTETICO", cpf: "11144477735" });
      const drivers = page.getByRole("list", { name: "Condutores" });
      await expect(drivers).toContainText("***.982.247-**");
      await expect(drivers).toContainText("***.444.777-**");
      await expect(page.locator("main")).not.toContainText("52998224725");
      await expect(page.locator("main")).not.toContainText("529.982.247-25");
      const goiania = { street: "Rua 2", number: "200", district: "Centro", city: "Goiânia", uf: "GO", cityIbge: GOIANIA, postalCode: "74003010" };
      await createCompanyParty(page, { name: REMETENTE, cnpj: remCnpj, email: "rem@sintetico.test", stateRegistration: IE_GO_REMETENTE, address: goiania });
      await createCompanyParty(page, { name: DESTINATARIO, cnpj: syntheticCnpj("223334440001"), email: "dest@sintetico.test",
        address: { ...goiania, city: "Anápolis", cityIbge: ANAPOLIS, postalCode: "75020010" } });
    });

    await test.step("prestação GO→GO com duas NF-e → prévia do CT-e com o ICMS do servidor e o selo de simulação", async () => {
      await newService(page, { cfop: "5353", endUf: "GO", endCity: ANAPOLIS, value: "1.000,00", keys: [nfe(101), nfe(102)] });
      const row = rowWith(page.getByRole("list", { name: "Prestações de transporte" }), "Prestação GO → GO");
      await expect(row).toContainText("2 NF-e transportadas");
      await row.getByRole("button", { name: "Emitir CT-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir CT-e" });
      const taxes = preview.getByRole("list", { name: "Impostos do CT-e" });
      await expect(taxes).toContainText("ICMS · CST 00");
      await expect(taxes).toContainText("17 % sobre R$ 1.000,00");
      await expect(taxes).toContainText("R$ 170,00");
      await expect(preview).toContainText("Devido a GO, prestação interna.");
      await expect(preview).toContainText(SIMULATION_SEAL);
      await expect(preview.getByRole("list", { name: "Fontes das regras" })).toContainText(`Regra de operação "${ICMS_RULE}"`);
      // Caminho negativo (FIX-O15, R-F4-31): o emissor padrão (open_notas_br) só aceita o RNTRC do cofre DELE (ONB-073), e o DZ23
      // lê esse "sim/não" nas capacidades do emissor (ONB-T29). Sem a declaração, o portão segura o CT-e ANTES de enviar.
      await setEmitterRntrc(page, company, false);
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      await expect(preview).toContainText("O RNTRC do transportador ainda não foi configurado no emissor para este estabelecimento.");
      await expect(preview).toContainText("cofre do emissor fiscal");
      summary.cteSemRntrcNoEmissor = (await preview.innerText()).split("\n").filter((line) => /RNTRC/u.test(line));
      expect((await issueRequests(page, company)).openNotas.filter((request) => request.path === "/v2/cte/documentos")).toEqual([]);
      expect(await transportDocuments(page, company, "cte")).toEqual([]);
      await preview.getByRole("button", { name: "Voltar" }).click();
    });

    let cteKey = "";
    await test.step("com o RNTRC declarado pelo emissor → CT-e Autorizada (modelo 57) com o selo; DACTE com o hash gravado", async () => {
      await setEmitterRntrc(page, company, true);
      await openFiscalModel(page, "Transporte (CT-e)");
      await rowWith(page.getByRole("list", { name: "Prestações de transporte" }), "Prestação GO → GO").getByRole("button", { name: "Emitir CT-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir CT-e" });
      await expect(preview).toContainText(SIMULATION_SEAL);
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      const progress = preview.getByRole("status", { name: "Situação da nota" });
      await expect(progress).toContainText("Autorizada", { timeout: 60_000 });
      cteKey = (await progress.locator("dd").first().innerText()).trim();
      expect(cteKey).toMatch(/^\d{44}$/u);
      expect(cteKey.slice(20, 22)).toBe("57");
      const cteId = /\/dashboard\/fiscal\/([0-9a-f-]{36})/u.exec((await progress.getByRole("link", { name: "Abrir a nota" }).getAttribute("href")) ?? "")![1]!;
      await preview.getByRole("button", { name: "Fechar" }).click();
      expect((await issueRequests(page, company)).openNotas.filter((request) => request.path === "/v2/cte/documentos")).toHaveLength(1);
      await runFiscalWorker(page, company, "arquivo-fiscal-pendente");
      await openNote(page, cteId);
      await expect(page.locator("main")).toContainText(SIMULATION_SEAL);
      const pdf = await downloadNoteFile(page, "Baixar PDF", testInfo.outputPath("dacte.pdf"));
      expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      const kinds = await dbSelect<{ kind: string }>(page, company, "SELECT kind FROM public.fiscal_document_files WHERE document_id = $1", [cteId]);
      const pdfKind = kinds.find((file) => /pdf|dacte|representacao/iu.test(file.kind))?.kind;
      expect(pdfKind, `arquivos gravados: ${kinds.map((file) => file.kind).join(", ")}`).toBeTruthy();
      expect(await recordedFileSha(page, company, cteId, pdfKind!)).toBe(pdf.sha256);
      summary.cte = { chave: cteKey, dacteSha256: pdf.sha256, arquivo: pdfKind };
    });

    await test.step("prestação GO→SP: ICMS interestadual só com o ato oficial (RSF 22/1989); sem cálculo possível, não deixa emitir", async () => {
      // Tomador contribuinte (o remetente, com IE): a alíquota interestadual vem do ato oficial guardado no catálogo.
      await newService(page, { cfop: "6353", endUf: "SP", endCity: SAO_PAULO, value: "2.000,00", keys: [nfe(103)] });
      const services = page.getByRole("list", { name: "Prestações de transporte" });
      await rowWith(services, "R$ 2.000,00").getByRole("button", { name: "Emitir CT-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir CT-e" });
      await expect(preview.getByRole("list", { name: "Impostos do CT-e" })).toContainText("12 % sobre R$ 2.000,00");
      await expect(preview.getByRole("list", { name: "Impostos do CT-e" })).toContainText("R$ 240,00");
      await expect(preview).toContainText("Devido a GO, prestação interestadual.");
      await expect(preview.getByRole("list", { name: "Fontes das regras" })).toContainText("Resolução do Senado Federal nº 22, de 19 de maio de 1989");
      await preview.getByRole("button", { name: "Voltar" }).click();
      // Tomador NÃO contribuinte (o destinatário, sem IE): a partilha com a UF de fim não tem cálculo no DZ23 → lacuna, sem emitir.
      await newService(page, { cfop: "6353", endUf: "SP", endCity: SAO_PAULO, value: "3.000,00", keys: [nfe(104)], taker: "destinatario" });
      await rowWith(services, "R$ 3.000,00").getByRole("button", { name: "Emitir CT-e" }).click();
      await expect(preview).toContainText(/Não foi possível calcular os impostos/u);
      await expect(preview).toContainText("ICMSUFFim");
      await expect(preview.getByRole("button", { name: "Confirmar e emitir" })).toHaveCount(0);
      summary.cteGoSp = {
        contribuinte: "12 % sobre R$ 2.000,00 = R$ 240,00 (RSF 22/1989)",
        naoContribuinte: (await preview.innerText()).split("\n").find((line) => line.includes("ICMSUFFim")) ?? null,
      };
      await preview.getByRole("button", { name: "Fechar" }).first().click();
    });
    let mdfeId = "";
    await test.step("manifesto → MDF-e autorizado (modelo 58) com o selo; DAMDFE com o hash gravado", async () => {
      await newOwnCargoManifest(page, accessKey({ uf: "52", yymm: "2612", cnpj: company.cnpj, model: "55", series: 1, number: 201, code: 20_000_201 }));
      const row = rowWith(page.getByRole("list", { name: "Manifestos de transporte" }), "Manifesto GO → GO");
      await row.getByRole("button", { name: "Emitir MDF-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir MDF-e" });
      await expect(preview).toContainText("sem tributo (MDF-e)");
      await expect(preview).toContainText(SIMULATION_SEAL);
      await expect(preview).toContainText("Condutor Um SINTETICO · ***.982.247-**");
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      const progress = preview.getByRole("status", { name: "Situação da nota" });
      await expect(progress).toContainText("Autorizada", { timeout: 60_000 });
      const key = (await progress.locator("dd").first().innerText()).trim();
      expect(key).toMatch(/^\d{44}$/u);
      expect(key.slice(20, 22)).toBe("58");
      mdfeId = /\/dashboard\/fiscal\/([0-9a-f-]{36})/u.exec((await progress.getByRole("link", { name: "Abrir a nota" }).getAttribute("href")) ?? "")![1]!;
      await preview.getByRole("button", { name: "Fechar" }).click();
      await runFiscalWorker(page, company, "arquivo-fiscal-pendente");
      await openNote(page, mdfeId);
      await expect(page.locator("main")).toContainText(SIMULATION_SEAL);
      const pdf = await downloadNoteFile(page, "Baixar PDF", testInfo.outputPath("damdfe.pdf"));
      expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      const kinds = await dbSelect<{ kind: string; sha256: string }>(page, company, "SELECT kind, sha256 FROM public.fiscal_document_files WHERE document_id = $1", [mdfeId]);
      const pdfKind = kinds.find((file) => /pdf|damdfe|representacao/iu.test(file.kind))?.kind;
      expect(pdfKind, `arquivos gravados: ${kinds.map((file) => file.kind).join(", ")}`).toBeTruthy();
      expect(await recordedFileSha(page, company, mdfeId, pdfKind!)).toBe(pdf.sha256);
      summary.mdfe = { chave: key, damdfeSha256: pdf.sha256, arquivo: pdfKind };
    });

    let providerMdfeId = "";
    await test.step("manifesto de PRESTADOR com o CT-e autorizado → MDF-e autorizado (o RNTRC declarado pelo emissor vale)", async () => {
      await newProviderManifest(page, cteKey);
      const row = providerManifestRow(page);
      await row.getByRole("button", { name: "Emitir MDF-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir MDF-e" });
      await expect(preview).toContainText(SIMULATION_SEAL);
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      const progress = preview.getByRole("status", { name: "Situação da nota" });
      await expect(progress).toContainText("Autorizada", { timeout: 60_000 });
      const key = (await progress.locator("dd").first().innerText()).trim();
      expect(key.slice(20, 22)).toBe("58");
      providerMdfeId = /\/dashboard\/fiscal\/([0-9a-f-]{36})/u.exec((await progress.getByRole("link", { name: "Abrir a nota" }).getAttribute("href")) ?? "")![1]!;
      await preview.getByRole("button", { name: "Fechar" }).click();
      const sent = (await issueRequests(page, company)).openNotas.filter((request) => request.path === "/v2/mdfe/documentos");
      const body = JSON.stringify(await dbSelect(page, company, "SELECT origin_kind, type FROM public.fiscal_documents WHERE id = $1", [providerMdfeId]));
      summary.mdfePrestador = { chave: key, cte: cteKey, pedidosMdfe: sent.length, documento: body };
    });

    await test.step("Incluir condutor → evento na linha do tempo; Encerrar → Encerrado com protocolo (MDF-e do prestador)", async () => {
      await openFiscalModel(page, "Manifestos (MDF-e)");
      const row = providerManifestRow(page);
      await row.getByRole("button", { name: "Incluir condutor" }).click();
      const add = page.getByRole("dialog", { name: "Incluir condutor" });
      await selectByText(add.getByLabel("Condutor"), "Condutor Dois SINTETICO");
      await add.getByRole("button", { name: "Conferir" }).click();
      await add.getByRole("button", { name: "Incluir o condutor" }).click();
      await expect(add.getByRole("status", { name: "Resultado da inclusão" })).toBeVisible({ timeout: 60_000 });
      summary.inclusaoCondutor = await add.getByRole("status", { name: "Resultado da inclusão" }).innerText();
      await add.getByRole("button", { name: "Fechar" }).first().click();
      await expect(row.getByRole("list", { name: "Condutores do manifesto" })).toContainText("Condutor Dois SINTETICO · ***.444.777-**");
      await openNote(page, providerMdfeId);
      await expect(page.locator("main")).toContainText(/condutor/iu);

      await openFiscalModel(page, "Manifestos (MDF-e)");
      await row.getByRole("button", { name: "Encerrar MDF-e" }).click();
      const close = page.getByRole("dialog", { name: "Encerrar MDF-e" });
      await close.getByLabel("UF de encerramento").selectOption("GO");
      await close.getByLabel("Município de encerramento (IBGE)").fill(ANAPOLIS);
      await close.getByRole("button", { name: "Conferir" }).click();
      await close.getByRole("button", { name: "Encerrar o MDF-e" }).click();
      const result = close.getByRole("status", { name: "Resultado do encerramento" });
      await expect(result).toBeVisible({ timeout: 60_000 });
      summary.encerramento = await result.innerText();
      await close.getByRole("button", { name: "Fechar" }).first().click();
      await expect(row).toContainText(/Encerrado em .* · protocolo \d{15}/u, { timeout: 60_000 });
      await expect(row.getByRole("button", { name: "Cancelar MDF-e" })).toHaveCount(0);
    });

    await test.step("referência com QUEDA no MDF-e → Situação incerta → reconsulta resolve sem segundo documento", async () => {
      await newOwnCargoManifest(page, accessKey({ uf: "52", yymm: "2612", cnpj: company.cnpj, model: "55", series: 1, number: 202, code: 20_000_202 }));
      const manifests = await dbSelect<{ id: string }>(page, company, "SELECT id FROM public.fiscal_manifests ORDER BY created_at DESC LIMIT 1");
      const reference = await forceProviderRule(page, company, { originKind: "manifesto", originId: manifests[0]!.id, type: "mdfe", attempt: 1, rule: "QUEDA" });
      const row = page.getByRole("list", { name: "Manifestos de transporte" }).getByRole("listitem").filter({ hasText: "Manifesto GO → GO" }).filter({ has: page.getByRole("button", { name: "Emitir MDF-e" }) }).first();
      await row.getByRole("button", { name: "Emitir MDF-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir MDF-e" });
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      await expect(preview.getByRole("status", { name: "Situação da nota" })).toContainText(/Situação incerta/u, { timeout: 60_000 });
      const documents = (await transportDocuments(page, company, "mdfe")).filter((doc) => doc.reference === reference);
      expect(documents).toHaveLength(1);
      await preview.getByRole("button", { name: "Fechar" }).click();
      await runFiscalWorker(page, company, "reconsulta-fiscal");
      await waitNoteStatus(page, documents[0]!.id, /Autorizada/u);
      expect((await transportDocuments(page, company, "mdfe")).filter((doc) => doc.origin_id === manifests[0]!.id)).toHaveLength(1);
      expect((await issueRequests(page, company)).openNotas.filter((request) => request.ref === reference)).toHaveLength(1);
      summary.queda = { referencia: reference, documentos: 1, pedidosAoEmissor: 1 };
    });

    await test.step("referência com QUEDA no CT-e → Situação incerta → reconsulta resolve sem segunda nota", async () => {
      await newService(page, { cfop: "5353", endUf: "GO", endCity: ANAPOLIS, value: "1.500,00", keys: [nfe(105)] });
      const services = await dbSelect<{ id: string }>(page, company, "SELECT id FROM public.transport_services ORDER BY created_at DESC LIMIT 1");
      const reference = await forceProviderRule(page, company, { originKind: "prestacao_transporte", originId: services[0]!.id, type: "cte", attempt: 1, rule: "QUEDA" });
      await rowWith(page.getByRole("list", { name: "Prestações de transporte" }), "R$ 1.500,00").getByRole("button", { name: "Emitir CT-e" }).click();
      const preview = page.getByRole("dialog", { name: "Emitir CT-e" });
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      await expect(preview.getByRole("status", { name: "Situação da nota" })).toContainText(/Situação incerta/u, { timeout: 60_000 });
      const documents = (await transportDocuments(page, company, "cte")).filter((doc) => doc.reference === reference);
      expect(documents).toHaveLength(1);
      await preview.getByRole("button", { name: "Fechar" }).click();
      await runFiscalWorker(page, company, "reconsulta-fiscal");
      await waitNoteStatus(page, documents[0]!.id, /Autorizada/u);
      expect((await transportDocuments(page, company, "cte")).filter((doc) => doc.origin_id === services[0]!.id)).toHaveLength(1);
      expect((await issueRequests(page, company)).openNotas.filter((request) => request.ref === reference)).toHaveLength(1);
      summary.quedaCte = { referencia: reference, documentos: 1, pedidosAoEmissor: 1 };
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "transporte-cte-mdfe", [trace, testInfo.outputPath("dacte.pdf"), testInfo.outputPath("damdfe.pdf"), ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
