import { expect, type Page } from "@playwright/test";

import { confirmIfAsked } from "./confirmacao";
import { cscOf, maskedFill, openRoute, user, type F4Company } from "./f4-aceite";

/**
 * F4-J2 — configuração fiscal PELA TELA (Configurações › Fiscal e Integrações), reaproveitável pela M9. Cada passo é a tela
 * de verdade, com a mensagem de sucesso que ela mostra. Os passos com segredo (certificado A1 + senha, chave do emissor,
 * CSC da NFC-e) ficam em `connectSecrets`, que o spec chama ANTES de ligar o traço.
 */
export const SETTINGS_PATH = "/dashboard/configuracoes/fiscal";
/** IE SINTÉTICA de SP com dígitos válidos (a mesma dos testes do backend). */
export const IE_SP_SINTETICA = "110042490114";
export const IBGE_SAO_PAULO = "3550308";
export const IBGE_RIO_DE_JANEIRO = "3304557";

export type RuleEdit = {
  /** Nome da regra padrão ("Venda de mercadoria", "Venda ao consumidor", "Prestação de serviço"…). */
  rule: string;
  fields: Record<string, string>;
};

/** Regras do cenário 3 da C5 (Lucro Presumido, venda interna a contribuinte, CST 00, PIS/COFINS cumulativo). */
export const RULES_CENARIO_3: RuleEdit[] = [
  { rule: "Venda de mercadoria", fields: { "CST do ICMS": "00", "Alíquota de ICMS (%)": "18", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-SP 000000" } },
  { rule: "Venda ao consumidor", fields: { "CST do ICMS": "00", "Alíquota de ICMS (%)": "18", "CST de PIS/COFINS": "01", "cClassTrib (IBS/CBS)": "000001", "Quem validou (contador)": "Contador SINTETICO CRC-SP 000000" } },
];

export async function registerEstablishment(page: Page, input: { name: string; cnpj: string; cityIbge?: string; uf?: string; municipalRegistration?: string; stateRegistration?: string }) {
  await openRoute(page, SETTINGS_PATH);
  await page.getByRole("button", { name: "Cadastrar estabelecimento" }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByLabel("Nome do estabelecimento") });
  await dialog.getByLabel("Nome do estabelecimento").fill(input.name);
  await dialog.getByLabel("CNPJ").fill(input.cnpj);
  await dialog.getByLabel("Inscrição estadual (ou ISENTO)").fill(input.stateRegistration ?? IE_SP_SINTETICA);
  await dialog.getByLabel("Inscrição municipal (se houver)").fill(input.municipalRegistration ?? "12345");
  await dialog.getByRole("combobox", { name: /UF/u }).selectOption(input.uf ?? "SP");
  await dialog.getByLabel("Município (código IBGE, 7 dígitos)").fill(input.cityIbge ?? IBGE_SAO_PAULO);
  await dialog.getByLabel("Rua").fill("Avenida Paulista");
  await dialog.getByLabel("Número").fill("1000");
  await dialog.getByLabel("Bairro").fill("Bela Vista");
  await dialog.getByLabel("CEP").fill("01310100");
  await dialog.getByRole("button", { name: "Salvar estabelecimento" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("list", { name: "Estabelecimentos da empresa" })).toContainText(input.name);
}

export async function registerRegime(page: Page, input: { regime: "lucro_presumido" | "lucro_real" | "simples_nacional"; from: string }) {
  const form = page.getByRole("form", { name: "Registrar regime" });
  await form.getByLabel("Regime a registrar").selectOption(input.regime);
  await form.getByLabel("A partir de").fill(input.from);
  await form.getByLabel("Motivo da mudança").fill("Abertura da empresa SINTETICO");
  await form.getByRole("button", { name: "Registrar regime" }).click();
  await expect(form.getByRole("status")).toContainText("Regime registrado");
}

export async function createDefaultRules(page: Page) {
  await page.getByRole("button", { name: /^Criar as regras padrão/u }).click();
  await expect(page.getByRole("status").filter({ hasText: "regras padrão criadas" })).toBeVisible();
}

export async function editRule(page: Page, edit: RuleEdit) {
  await page.getByRole("button", { name: `Editar a regra ${edit.rule}`, exact: true }).click();
  const form = page.getByRole("form", { name: `Editar a regra ${edit.rule}` });
  for (const [label, value] of Object.entries(edit.fields)) {
    const field = form.getByLabel(label, { exact: true });
    // FIX-O13 (item 2): "ISS retido pelo tomador" é uma lista (sim, não, padrão do perfil).
    if ((await field.evaluate((element) => element.tagName)) === "SELECT") await field.selectOption(value);
    else await field.fill(value);
  }
  await form.getByRole("button", { name: "Salvar nova versão" }).click();
  await expect(form).toBeHidden();
}

/** Certificado A1, chave do emissor (Integrações) e CSC da NFC-e: chame ANTES de ligar o traço (segredos). */
export async function connectSecrets(page: Page, company: F4Company, options: { csc?: boolean } = {}) {
  // O emissor primeiro: o certificado segue direto para ele (sem a conexão, o servidor recusa com 409).
  await openRoute(page, "/dashboard/configuracoes/integracoes/open_notas_br");
  await maskedFill(page.getByLabel("Chave de API"), company.openNotasKey);
  await page.getByRole("button", { name: "Validar e conectar" }).click();
  await expect(page.getByText("Integração conectada")).toBeVisible();

  await openRoute(page, SETTINGS_PATH);
  const certificate = page.getByRole("form", { name: "Enviar o certificado" });
  await certificate.getByLabel("Arquivo do certificado (.pfx ou .p12)").setInputFiles(company.certificatePath);
  await maskedFill(certificate.getByLabel("Senha do certificado"), company.certificatePassword);
  await certificate.getByRole("button", { name: "Enviar certificado" }).click();
  const certificateSection = page.locator("#certificado");
  // Enviar certificado pede a confirmação de identidade; confirmada, o mesmo envio continua, sem escolher o arquivo de novo.
  await confirmIfAsked(page, user(company, "dono"), certificateSection.getByText("Titular", { exact: true }));
  await expect(certificateSection.getByText("Titular", { exact: true })).toBeVisible();
  await expect(certificateSection).toContainText(company.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/u, "$1.$2.$3/$4-$5"));
  if (options.csc !== false) {
    const csc = page.getByRole("form", { name: "Gravar o CSC" });
    await csc.getByLabel("Identificador do CSC").fill(cscOf(company).id);
    await maskedFill(csc.getByLabel("Código CSC"), cscOf(company).code);
    await csc.getByRole("button", { name: "Salvar CSC" }).click();
    await expect(page.locator("#csc-nfce")).not.toContainText("CSC ainda não configurado");
  }
}

/** Configuração fiscal completa da matriz (sem os segredos): estabelecimento, regime, regras padrão e as edições pedidas. */
export async function configureFiscal(page: Page, company: F4Company, options: {
  regime?: "lucro_presumido" | "lucro_real" | "simples_nacional"; regimeFrom?: string; rules?: RuleEdit[];
} = {}) {
  await registerEstablishment(page, { name: "Matriz SINTETICO", cnpj: company.cnpj });
  await registerRegime(page, { regime: options.regime ?? "lucro_presumido", from: options.regimeFrom ?? "2026-01-01" });
  await createDefaultRules(page);
  for (const edit of options.rules ?? RULES_CENARIO_3) await editRule(page, edit);
}

/** Passo a passo da configuração: tudo "Pronto" (o emissor em simulação é o estado honesto do simulador). */
export async function expectSetupReady(page: Page) {
  await openRoute(page, SETTINGS_PATH);
  const steps = page.getByRole("list", { name: "Passo a passo da configuração fiscal" });
  for (const step of ["Dados da empresa e inscrição estadual", "Regime tributário", "Certificado digital A1", "Regras por operação"]) {
    await expect(steps.getByRole("listitem").filter({ hasText: step })).toContainText("Pronto");
  }
}
