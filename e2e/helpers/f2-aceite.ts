import { expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import { CNPJ_CLIENTE_F2 } from "../stubs/cnpj-stub.mjs";

/**
 * F2-J2 — apoio dos specs do critério de pronto (pilha local do playwright.f2.config.ts).
 *
 * A pilha (`e2e/stubs/f2-stack.mjs`) cria uma empresa por spec e projeto, com dono, dois vendedores e
 * contador, e grava o arquivo da execução (fora do repositório, 0600). As senhas são desta execução e
 * nunca vão para log, traço nem relatório: o login acontece ANTES de o traço começar.
 */
export const F2_ENABLED = process.env.E2E_F2 === "1";
export const F2_SKIP_REASON = "Rode com: npm run e2e:f2 (playwright.f2.config.ts, pilha local)";

const RUN_FILE = join(tmpdir(), "dz23-f2-j2-execucao", "execucao.json");
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const EVIDENCE_DIR = process.env.E2E_F2_EVIDENCE;

/** Erro de tela do `ScreenState`/`StateShell`: o único `role="alert"` com `aria-live="assertive"` e título. */
export const SCREEN_ERROR_SELECTOR = 'div[role="alert"][aria-live="assertive"]:has(h1, h2, h3, h4)';

export type F2Spec = "orcamento" | "contrato" | "importacao" | "acesso";
export type F2UserKey = "dono" | "vendedor" | "vendedor2" | "contador";
export type F2User = { email: string; name: string; password: string };
export type F2Company = { name: string; tenantId: string; companyId: string; users: Record<F2UserKey, F2User> };
type F2Run = { runTag: string; apiUrl: string; appUrl: string; controlUrl: string; companies: Record<string, F2Company> };

export function readRun(): F2Run {
  return JSON.parse(readFileSync(RUN_FILE, "utf8")) as F2Run;
}

export function companyFor(spec: F2Spec, testInfo: TestInfo): F2Company & { key: string } {
  const key = `${spec}-${testInfo.project.name}`;
  const company = readRun().companies[key];
  if (!company) throw new Error(`empresa ${key} não está no arquivo da execução`);
  return { ...company, key };
}

/** Nada sai da máquina: pedido a host de fora é abortado e anotado. */
export async function blockExternalNetwork(context: BrowserContext): Promise<string[]> {
  const blocked: string[] = [];
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "data:" || url.protocol === "blob:" || LOCAL_HOSTS.has(url.hostname)) return route.continue();
    blocked.push(url.host);
    return route.abort("blockedbyclient");
  });
  return blocked;
}

/** Observa a tela inteira: qualquer erro de ScreenState que apareça, mesmo por um instante, é registrado. */
export async function watchScreenErrors(page: Page): Promise<string[]> {
  const found: string[] = [];
  const name = `__j2f2ReportScreenError${Math.random().toString(36).slice(2)}`;
  await page.exposeFunction(name, (title: string, url: string) => {
    found.push(`${url} → ${title}`);
  });
  await page.addInitScript(([selector, fn]) => {
    const seen = new WeakSet<Element>();
    const scan = () => {
      for (const element of Array.from(document.querySelectorAll(selector))) {
        if (seen.has(element)) continue;
        seen.add(element);
        const title = element.querySelector("h1, h2, h3, h4")?.textContent ?? "(sem título)";
        void (window as unknown as Record<string, (t: string, u: string) => void>)[fn]!(title, location.pathname + location.search);
      }
    };
    new MutationObserver(scan).observe(document, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", scan);
  }, [SCREEN_ERROR_SELECTOR, name] as const);
  return found;
}

/** Entra pelo formulário do app (fora do traço). */
export async function login(page: Page, user: F2User) {
  await page.goto("/auth/login");
  await page.getByRole("textbox", { name: "E-mail" }).fill(user.email);
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard/u);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

export async function startTrace(context: BrowserContext, title: string) {
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false, title });
}

/** Encerra o traço e confere que nenhuma senha da empresa foi parar nele (texto digitado ou corpo de pedido). */
export async function stopTrace(context: BrowserContext, testInfo: TestInfo, name: string, company: F2Company): Promise<string> {
  const path = testInfo.outputPath(`${name}.zip`);
  await context.tracing.stop({ path });
  const leaked = Object.entries(company.users).filter(([, user]) => zipContains(path, user.password)).map(([key]) => key);
  expect(leaked, `senha no traço ${name}`).toEqual([]);
  return path;
}

/** Lê todas as entradas de um .zip (formato do traço do Playwright) e diz se alguma contém `needle`. */
export function zipContains(path: string, needle: string): boolean {
  const zip = readFileSync(path);
  const target = Buffer.from(needle, "utf8");
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error(`zip inválido: ${path}`);
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    if (data.includes(target)) return true;
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return false;
}

/** Vai para uma rota pelo endereço (como um link salvo ou recarregar a página). */
export async function navigate(page: Page, path: string) {
  await page.goto(path);
}

/** Abre uma rota do app e espera o título da página. */
export async function openRoute(page: Page, path: string) {
  await navigate(page, path);
  // Por CSS e não por papel: com um painel modal aberto (?novo=1) o fundo fica aria-hidden.
  await expect(page.locator("h1").first()).toBeVisible();
}

/** Valor "R$ 1.234,56" → centavos. */
export function brlToCents(text: string): number {
  const match = /(-?)R\$\s*([\d.]+),(\d{2})/u.exec(text.replace(/\u00a0/gu, " "));
  if (!match) throw new Error(`sem valor em reais: ${text}`);
  const cents = Number(match[2]!.replace(/\./gu, "")) * 100 + Number(match[3]);
  return match[1] === "-" ? -cents : cents;
}

export function formatCents(cents: number): string {
  const value = (Math.abs(cents) / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${cents < 0 ? "-" : ""}R$ ${value}`;
}

/** Porta de controle da pilha: worker de contratos com relógio adiantado. */
export async function runContractsWorker(page: Page, companyKey: string, now: string): Promise<{ code: number; ticks: Array<Record<string, unknown>>; tail: string[] }> {
  const response = await page.request.post(`${readRun().controlUrl}/worker/contratos`, { data: { company: companyKey, now }, timeout: 120_000 });
  expect(response.ok(), `controle do worker: HTTP ${response.status()}`).toBe(true);
  return (await response.json()) as { code: number; ticks: Array<Record<string, unknown>>; tail: string[] };
}

/** Porta de controle da pilha: tira (ou devolve) um mês de um índice do simulador do BCB. */
export async function setIndexMonth(page: Page, series: number, month: string, valor: string | null) {
  const url = `${readRun().controlUrl}/bcb/${series}/${month}`;
  const response = valor === null ? await page.request.delete(url) : await page.request.put(url, { data: { valor } });
  expect(response.ok()).toBe(true);
}

/** Copia traço e vídeo para a pasta de evidências (E2E_F2_EVIDENCE) e grava um resumo. */
export async function saveEvidence(testInfo: TestInfo, name: string, files: string[], summary: Record<string, unknown>) {
  testInfo.annotations.push({ type: "f2-j2", description: JSON.stringify(summary) });
  if (!EVIDENCE_DIR) return;
  const dir = join(EVIDENCE_DIR, `${name}-${testInfo.project.name}`);
  mkdirSync(dir, { recursive: true });
  for (const file of files) if (existsSync(file)) copyFileSync(file, join(dir, file.split(/[\\/]/u).at(-1)!));
  writeFileSync(join(dir, "resumo.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

export async function createCustomerByCnpj(page: Page) {
  await openRoute(page, "/dashboard/contatos?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo cliente" });
  await dialog.getByText("Empresa", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "CNPJ" }).fill(CNPJ_CLIENTE_F2);
  await dialog.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
  await expect(dialog.getByRole("textbox", { name: "Nome", exact: true })).toHaveValue("CLIENTE APROVADO DO TESTE LTDA");
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

export async function openCustomer(page: Page) {
  await openRoute(page, "/dashboard/contatos");
  await page.getByText("CLIENTE APROVADO DO TESTE LTDA").first().click();
  await expect(page.getByRole("dialog", { name: /CLIENTE APROVADO/u })).toBeVisible();
}

export async function checkCredit(page: Page) {
  await openCustomer(page);
  const ficha = page.getByRole("dialog", { name: /CLIENTE APROVADO/u });
  await ficha.getByRole("tab", { name: "Crédito" }).click();
  await ficha.getByRole("button", { name: "Consultar crédito" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Consultar crédito agora?" });
  await expect(confirm).toContainText("É uma consulta paga");
  await confirm.getByRole("button", { name: "Confirmar e consultar" }).click();
  const panel = ficha.getByRole("tabpanel", { name: "Crédito" });
  await expect(panel.getByRole("status")).toContainText("aprovar");
  await expect(panel).toContainText("Situação: Sem restrição");
  await ficha.getByRole("button", { name: "Fechar" }).first().click();
}

/** Config › Vendas: um vendedor por pessoa (ligado ao usuário) e uma regra de comissão. */
export async function setupSalespersonAndRule(page: Page, sellers: F2User[], rule: { percent: string; base: "faturamento" | "recebimento"; salesperson: string | null }) {
  await openRoute(page, "/dashboard/configuracoes/vendas");
  await page.getByRole("tab", { name: "Vendedores" }).click();
  for (const seller of sellers) {
    await page.getByRole("button", { name: "Novo vendedor" }).click();
    const vendedor = page.getByRole("dialog", { name: "Novo vendedor" });
    await vendedor.getByLabel("Nome").fill(seller.name);
    await vendedor.getByLabel("Usuário do sistema").selectOption({ label: `${seller.name} (${seller.email})` });
    await vendedor.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(vendedor).toBeHidden();
  }

  await page.getByRole("tab", { name: "Regras de comissão" }).click();
  await page.getByRole("button", { name: "Nova regra" }).click();
  const regra = page.getByRole("dialog", { name: "Nova regra de comissão" });
  await regra.getByLabel("Vendedor").selectOption(rule.salesperson ? { label: rule.salesperson } : { index: 0 });
  await regra.getByLabel("Vale para").selectOption("geral");
  await regra.getByLabel("Comissão (%)").fill(rule.percent);
  await regra.getByLabel("Base").selectOption(rule.base);
  await regra.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(regra).toBeHidden();
}
