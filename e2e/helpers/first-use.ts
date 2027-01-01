import { expect, type BrowserContext, type Page } from "@playwright/test";

import { skipAccessKeyInvite } from "./access-key-invite";

/*
 * Cadastro e login de VERDADE do primeiro uso (F1-J2), usados por `first-use.spec.ts` e `first-use-recargas.spec.ts`: teste
 * grátis do checkout público → Stripe de teste local → e-mail na caixa local → cria a senha → entra → configuração inicial.
 */
const MAILBOX = "http://127.0.0.1:59444/mailbox";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type Journey = {
  key: "comercio" | "servicos" | "misto";
  companyName: string;
};

export function uniqueEmail(key: string, project: string): string {
  return `j2-${key}-${project}-${Date.now().toString(36)}@primeiro-uso.test`;
}

export function randomPassword(): string {
  // Só desta execução; nunca vai para log, traço nem relatório.
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return `J2-${Buffer.from(bytes).toString("base64url")}!9a`;
}

/** CPF sintético com dígitos válidos: cada jornada pede o próprio teste grátis. */
function randomCpf(): string {
  const digits = Array.from(crypto.getRandomValues(new Uint8Array(9)), (value) => value % 10);
  for (const length of [9, 10]) {
    const sum = digits.slice(0, length).reduce((total, digit, index) => total + digit * (length + 1 - index), 0);
    digits.push(((sum * 10) % 11) % 10);
  }
  return digits.join("");
}

/** Nada sai da máquina: pedido a host de fora é abortado e anotado. */
export async function blockExternalNetwork(context: BrowserContext, blocked: string[]) {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "data:" || url.protocol === "blob:" || LOCAL_HOSTS.has(url.hostname)) return route.continue();
    blocked.push(url.host);
    return route.abort("blockedbyclient");
  });
}

/** Cadastro pelo app até o link de primeiro acesso (traço ligado). */
export async function signUp(page: Page, email: string, journey: Journey) {
  await page.goto("/auth/register");
  await page.getByRole("link", { name: /^Essencial/u }).click();
  await expect(page.getByRole("heading", { level: 1, name: /Teste o Essencial com 14 dias grátis/u })).toBeVisible();
  await page.getByRole("textbox", { name: "Seu nome" }).fill(`Dona ${journey.key}`);
  await page.getByRole("textbox", { name: "E-mail de acesso" }).fill(email);
  await page.getByRole("textbox", { name: "Nome da empresa" }).fill(journey.companyName);
  await page.getByRole("textbox", { name: "CNPJ da empresa ou seu CPF" }).fill(randomCpf());
  await page.getByRole("checkbox", { name: /Termos de Uso/u }).check();
  await page.getByRole("checkbox", { name: /Política de Privacidade/u }).check();
  await page.getByRole("button", { name: "Começar teste grátis" }).click();
  let code = "";
  await expect.poll(async () => {
    const response = await page.request.get(`${MAILBOX}?to=${encodeURIComponent(email)}`);
    const messages = (await response.json()) as Array<{ text: string }>;
    code = /\b\d{6}\b/u.exec(messages.at(-1)?.text ?? "")?.[0] ?? "";
    return code;
  }, { timeout: 30_000, message: "e-mail com o código do teste grátis" }).not.toBe("");
  await page.getByRole("textbox", { name: "Código de 6 números" }).fill(code);
  await page.getByRole("button", { name: "Confirmar código e começar" }).click();

  // Página do Stripe de teste (local): 14 dias grátis, sem cartão.
  await expect(page).toHaveURL(/127\.0\.0\.1:59444|localhost:59444/u);
  await page.getByRole("button", { name: "Começar teste grátis" }).click();
  await expect(page).toHaveURL(/\/checkout\/success/u);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  // Caixa de e-mail local: o link de primeiro acesso que o backend mandou.
  let link = "";
  await expect.poll(async () => {
    const response = await page.request.get(`${MAILBOX}?to=${encodeURIComponent(email)}`);
    const messages = (await response.json()) as Array<{ text: string }>;
    link = /https?:\/\/\S+\/onboarding\/first-login\?token=\S+/u.exec(messages.at(-1)?.text ?? "")?.[0] ?? "";
    return link;
  }, { timeout: 30_000, message: "e-mail de primeiro acesso" }).not.toBe("");
  return link;
}

/** Cria a senha e entra (FORA do traço). */
export async function createPasswordAndLogin(page: Page, link: string, email: string, password: string) {
  await page.goto(link);
  await page.getByRole("textbox", { name: "Nova senha" }).fill(password);
  await page.getByRole("textbox", { name: "Confirmar senha" }).fill(password);
  await page.getByRole("button", { name: "Criar senha e continuar" }).click();
  await expect(page).toHaveURL(/\/auth\/login/u);
  await page.getByRole("textbox", { name: "E-mail" }).fill(email);
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page).toHaveURL(/\/onboarding$/u);
  await expect(page.getByRole("heading", { level: 1, name: "Configuração inicial" })).toBeVisible();
  // Sai da tela de login antes de voltar a gravar.
  await page.getByRole("region", { name: "Sua empresa" }).waitFor();
}

export async function lookUpCnpj(page: Page, cnpj: string) {
  const region = page.getByRole("region", { name: "Sua empresa" });
  await region.getByRole("textbox", { name: "CNPJ" }).fill(cnpj);
  await region.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
  await expect(region.getByRole("status", { name: "Situação da consulta do CNPJ" })).toContainText("Dados encontrados");
  await region.getByRole("button", { name: "Continuar" }).click();
}

export async function finishOnboarding(page: Page, branchTitle: string) {
  const ready = page.getByRole("region", { name: "Pronto" });
  await expect(ready).toContainText(branchTitle);
  await ready.getByRole("button", { name: "Concluir e ir para o Início" }).click();
  await skipAccessKeyInvite(page);
  await expect(page).toHaveURL(/\/dashboard$/u);
  await expect(page.getByText("Empresa não identificada")).toHaveCount(0);
}
