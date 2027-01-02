import { expect, type Locator, type Page } from "@playwright/test";

import { maskedFill, openRoute, type F4Company } from "./f4-aceite";
import { SETTINGS_PATH } from "./f4-fiscal-setup";
import { skipAccessKeyInvite } from "./access-key-invite";

/**
 * F4-M9 — apoio dos specs dos modelos adicionais (CT-e, MDF-e, NFCom, NFGas, DC-e) sobre a pilha da J2. Tudo pela tela, como a
 * dona faria: a EMPRESA (C, D, E ou F, SINTÉTICA) é criada pelo próprio teste em "Adicionar empresa", com o CNPJ que a base de
 * CNPJ falsa da pilha responde com o CNAE do ramo; o ramo sugerido pelo CNAE decide as abas de "Notas fiscais".
 */
export const FISCAL_PATH = "/dashboard/fiscal";

/** Modelos sem motor (DEC-69, REQ-F4-114): nunca aparecem na tela (nome do catálogo e sigla). */
export const MODELS_WITHOUT_ENGINE = [/NF3-?e/iu, /NFAg/iu, /BP-?e/iu, /GTV-?e/iu, /energia el[eé]trica/iu, /bilhete de passagem/iu, /guia de transporte de valores/iu];

/**
 * A dona confere no seletor de empresas que pode "Adicionar empresa" (achado da M9: o `/me` apagava o papel do inquilino) e fecha
 * o seletor sem criar nada — a empresa nova do seletor nasce sem assinatura e não emite (a licença é por empresa).
 */
export async function expectAddCompanyOffered(page: Page) {
  await openRoute(page, "/dashboard");
  await page.getByRole("button", { name: /Trocar de empresa$/u }).click();
  await expect(page.getByRole("button", { name: "Adicionar empresa" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Adicionar empresa" })).toBeHidden();
}

/**
 * Primeiro acesso da dona da empresa nova: o login leva ao cadastro inicial obrigatório (`/onboarding`). A senha é conferida
 * mascarada antes de digitar (FIX-O13, item 15). Com a pilha reaproveitada (E2E_F4_REUSE=1) e o cadastro já feito, cai no Início.
 */
export async function firstLogin(page: Page, person: { email: string; password: string }): Promise<"onboarding" | "dashboard"> {
  await page.goto("/auth/login");
  await page.getByRole("textbox", { name: "E-mail" }).fill(person.email);
  await maskedFill(page.getByRole("textbox", { name: "Senha", exact: true }), person.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page).toHaveURL(/\/(onboarding|dashboard)$/u, { timeout: 30_000 });
  if (/\/onboarding$/u.test(page.url())) return "onboarding";
  expect(process.env.E2E_F4_REUSE, "o primeiro acesso da empresa nova tem de pedir o cadastro inicial").toBe("1");
  return "dashboard";
}

/**
 * Cadastro inicial da empresa pela tela (`/onboarding`, a mesma tela do primeiro acesso, que o seed da pilha pula): CNPJ →
 * "Buscar dados pelo CNPJ" (a base falsa devolve o CNAE do ramo) → sugestão do ramo pelo CNAE → "Confirmar" → "Concluir e ir para o
 * Início". O ramo e o subtipo gravados decidem as abas de "Notas fiscais".
 */
export async function onboardCompanyByScreen(page: Page, company: F4Company, expected: { suggestion: string }) {
  await expect(page.getByRole("heading", { level: 1, name: "Configuração inicial" })).toBeVisible();
  await expect(page.getByText("Configuração obrigatória do primeiro acesso")).toBeVisible();
  const region = page.getByRole("region", { name: "Sua empresa" });
  await region.getByRole("textbox", { name: "CNPJ" }).fill(company.cnpj);
  await region.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
  await expect(region.getByRole("status", { name: "Situação da consulta do CNPJ" })).toContainText("Dados encontrados");
  await region.getByRole("button", { name: "Continuar" }).click();
  const suggestion = page.getByRole("region", { name: "Sugestão para a sua empresa" });
  await expect(suggestion).toContainText(expected.suggestion);
  await suggestion.getByRole("button", { name: "Confirmar" }).click();
  const ready = page.getByRole("region", { name: "Pronto" });
  await expect(ready).toContainText(expected.suggestion);
  await ready.getByRole("button", { name: "Concluir e ir para o Início" }).click();
  await skipAccessKeyInvite(page);
  await expect(page).toHaveURL(/\/dashboard$/u, { timeout: 30_000 });
}

/** Só para depurar com a pilha reaproveitada (E2E_F4_REUSE=1): a configuração fiscal desta empresa já foi feita numa rodada anterior? */
export async function configuredInEarlierRun(page: Page, establishment: string): Promise<boolean> {
  if (process.env.E2E_F4_REUSE !== "1") return false;
  await openRoute(page, SETTINGS_PATH);
  await expect(page.getByRole("button", { name: "Cadastrar estabelecimento" })).toBeVisible();
  const list = page.getByRole("list", { name: "Estabelecimentos da empresa" });
  return (await list.count()) > 0 && (await list.innerText()).includes(establishment);
}

/** Estabelecimento (matriz) com o endereço da UF da empresa. */
export async function registerEstablishmentAt(page: Page, input: {
  name: string; cnpj: string; uf: string; cityIbge: string; stateRegistration: string; street: string; number: string; district: string; postalCode: string;
}) {
  await openRoute(page, SETTINGS_PATH);
  await page.getByRole("button", { name: "Cadastrar estabelecimento" }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByLabel("Nome do estabelecimento") });
  await dialog.getByLabel("Nome do estabelecimento").fill(input.name);
  await dialog.getByLabel("CNPJ").fill(input.cnpj);
  await dialog.getByLabel("Inscrição estadual (ou ISENTO)").fill(input.stateRegistration);
  await dialog.getByLabel("Inscrição municipal (se houver)").fill("12345");
  await dialog.getByRole("combobox", { name: /UF/u }).selectOption(input.uf);
  await dialog.getByLabel("Município (código IBGE, 7 dígitos)").fill(input.cityIbge);
  await dialog.getByLabel("Rua").fill(input.street);
  await dialog.getByLabel("Número").fill(input.number);
  await dialog.getByLabel("Bairro").fill(input.district);
  await dialog.getByLabel("CEP").fill(input.postalCode);
  await dialog.getByRole("button", { name: "Salvar estabelecimento" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("list", { name: "Estabelecimentos da empresa" })).toContainText(input.name);
}

export type PartyAddress = { street: string; number: string; district: string; city: string; uf: string; cityIbge: string; postalCode: string };

/** Pessoa jurídica cadastrada à mão (sem a busca), com o município IBGE; contribuinte do ICMS quando há IE. */
export async function createCompanyParty(page: Page, input: { name: string; cnpj: string; email: string; stateRegistration?: string; address: PartyAddress }) {
  await openRoute(page, "/dashboard/contatos?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo cliente" });
  await dialog.getByText("Empresa", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Nome", exact: true }).fill(input.name);
  await dialog.getByRole("textbox", { name: "CNPJ" }).fill(input.cnpj);
  await dialog.getByRole("textbox", { name: "E-mail" }).fill(input.email);
  if (input.stateRegistration) {
    await dialog.getByLabel("Contribuinte do ICMS").selectOption("contribuinte");
    await dialog.getByRole("textbox", { name: "Inscrição estadual" }).fill(input.stateRegistration);
    await dialog.getByLabel("UF da inscrição estadual").selectOption(input.address.uf);
  }
  await dialog.getByRole("button", { name: "Adicionar endereço" }).click();
  await dialog.getByLabel("CEP", { exact: true }).fill(input.address.postalCode);
  await dialog.getByLabel("Rua", { exact: true }).fill(input.address.street);
  await dialog.getByLabel("Número", { exact: true }).fill(input.address.number);
  await dialog.getByLabel("Bairro", { exact: true }).fill(input.address.district);
  await dialog.getByLabel("Cidade", { exact: true }).fill(input.address.city);
  await dialog.getByLabel("UF", { exact: true }).selectOption(input.address.uf);
  await dialog.getByLabel("Município (código IBGE)", { exact: true }).fill(input.address.cityIbge);
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expectDialogClosed(dialog, `cadastro de ${input.name}`);
}

/** Espera a janela fechar; se não fechar, a falha traz os avisos que a tela mostrou (campo inválido, recusa do servidor). */
export async function expectDialogClosed(dialog: Locator, what: string) {
  try {
    await expect(dialog).toBeHidden({ timeout: 20_000 });
  } catch {
    const notes = await dialog.locator('[role="alert"], [aria-invalid="true"], .text-danger, .text-destructive').allInnerTexts().catch(() => []);
    throw new Error(`${what}: a janela não fechou. Avisos na tela: ${notes.filter(Boolean).join(" | ").slice(0, 1500) || "(nenhum)"}`);
  }
}

/** Notas fiscais: abre a aba do modelo (ou o item de "Mais tipos") e devolve a página. */
export async function openFiscalModel(page: Page, label: string) {
  await openRoute(page, FISCAL_PATH);
  // As abas dependem do ramo (vem do servidor): contar antes de elas aparecerem mandaria procurar o modelo em "Mais tipos".
  await expect(page.getByRole("tablist").first()).toBeVisible();
  const tab = page.getByRole("tab", { name: label, exact: true });
  const more = page.getByLabel("Mais tipos");
  // As abas dependem do ramo e chegam depois da tela: espera o modelo aparecer num dos dois lugares antes de escolher o caminho.
  await expect.poll(async () => (await tab.count()) + (await more.locator("option").filter({ hasText: label }).count()), { message: `${label}: nem aba nem "Mais tipos"` }).toBeGreaterThan(0);
  if (await tab.count()) {
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    return;
  }
  await more.selectOption({ label });
}

/** Rótulos das abas e de "Mais tipos" de Notas fiscais (o que a pessoa vê). */
export async function fiscalTypeLabels(page: Page): Promise<{ tabs: string[]; more: string[] }> {
  await openRoute(page, FISCAL_PATH);
  await expect(page.getByRole("tablist").first()).toBeVisible();
  const tabs = (await page.getByRole("tab").allInnerTexts()).map((text) => text.trim());
  const more = (await page.getByLabel("Mais tipos").count()) ? (await page.getByLabel("Mais tipos").locator("option").allInnerTexts()).map((text) => text.trim()).filter((text) => text !== "Escolha um tipo") : [];
  return { tabs, more };
}

/** Nenhum modelo sem motor no texto visível nem nas opções (selects) da página atual. */
export async function expectNoModelWithoutEngine(page: Page, where: string) {
  const text = await page.locator("body").innerText();
  const options = (await page.locator("option").allInnerTexts()).join("\n");
  for (const pattern of MODELS_WITHOUT_ENGINE) {
    expect(pattern.test(text), `${where}: "${String(pattern)}" no texto`).toBe(false);
    expect(pattern.test(options), `${where}: "${String(pattern)}" nas opções`).toBe(false);
  }
}

/** Botão dentro do item da lista que contém o texto. */
export function rowWith(list: Locator, text: string | RegExp): Locator {
  return list.getByRole("listitem").filter({ hasText: text }).first();
}

/** CNPJ SINTÉTICO com os dois dígitos verificadores a partir de 12 dígitos. */
export function syntheticCnpj(base12: string): string {
  const digits = base12.split("").map(Number);
  const dv = (weights: number[]) => {
    const rest = weights.reduce((sum, weight, index) => sum + weight * digits[index]!, 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  digits.push(dv([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  digits.push(dv([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  return digits.join("");
}

/**
 * Abre a página só se a pessoa não estiver nela: cada recarga refaz a sessão (`/api/auth/refresh` + `/api/auth/me`) e, em
 * sequência rápida, bate no limite de pedidos do `/me` (429), que a tela mostra como "Não foi possível confirmar o seu acesso".
 */
async function stayOn(page: Page, path: string) {
  if (new URL(page.url()).pathname === path) return;
  await openRoute(page, path);
}

/** Configurações fiscais › Transportador (RNTRC): grava o número do estabelecimento. */
export async function saveCarrierRntrc(page: Page, rntrc: string) {
  await stayOn(page, SETTINGS_PATH);
  const form = page.getByRole("form", { name: "RNTRC do transportador" });
  await form.getByLabel("RNTRC do transportador (8 dígitos)").fill(rntrc);
  await form.getByRole("button", { name: "Salvar RNTRC" }).click();
  await expect(form).toContainText(`RNTRC salvo: ${rntrc}.`);
}

/** Configurações fiscais › Veículos: veículo de tração próprio. */
export async function registerTractor(page: Page, input: { plate: string; tareKg: string; capacityKg: string; uf: string }) {
  await stayOn(page, SETTINGS_PATH);
  const form = page.getByRole("form", { name: "Cadastrar veículo" });
  await form.getByLabel("Tipo de veículo").selectOption("tracao");
  await form.getByLabel("Placa").fill(input.plate);
  await form.getByLabel("Tara (kg)").fill(input.tareKg);
  await form.getByLabel("Capacidade (kg)").fill(input.capacityKg);
  await form.getByLabel("Carroceria").selectOption("02");
  await form.getByLabel("Tipo de rodado").selectOption("03");
  await form.getByLabel("UF de licenciamento").selectOption(input.uf);
  await form.getByRole("button", { name: "Cadastrar veículo" }).click();
  await expect(form).toContainText(`Veículo ${input.plate} cadastrado.`);
}

/** Configurações fiscais › Condutores: o CPF vai uma vez e volta só mascarado. */
export async function registerDriver(page: Page, input: { name: string; cpf: string }) {
  await stayOn(page, SETTINGS_PATH);
  const form = page.getByRole("form", { name: "Cadastrar condutor" });
  await form.getByLabel("Nome do condutor").fill(input.name);
  await form.getByLabel("CPF do condutor").fill(input.cpf);
  await form.getByRole("button", { name: "Cadastrar condutor" }).click();
  await expect(form).toContainText(`Condutor ${input.name} cadastrado. O CPF não aparece mais na tela.`);
  await expect(form.getByLabel("CPF do condutor")).toHaveValue("");
}

/** Chave de acesso SINTÉTICA de 44 posições com o dígito verificador (módulo 11), no leiaute das chaves da SEFAZ. */
export function accessKey(input: { uf: string; yymm: string; cnpj: string; model: string; series: number; number: number; code: number }): string {
  const base = `${input.uf}${input.yymm}${input.cnpj}${input.model}${String(input.series).padStart(3, "0")}${String(input.number).padStart(9, "0")}1${String(input.code).padStart(8, "0")}`;
  let weight = 2;
  let sum = 0;
  for (let index = base.length - 1; index >= 0; index -= 1) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rest = sum % 11;
  return `${base}${rest < 2 ? 0 : 11 - rest}`;
}
