import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registrarSegredos } from "./traco-aberto";

export { blockExternalNetwork, brlToCents, formatCents, login, openRoute, startTrace, stopTrace, watchScreenErrors } from "./f2-aceite";

/**
 * F3-J2 — apoio dos specs do critério de pronto da F3 (pilha local do playwright.f3.config.ts).
 *
 * A pilha (`e2e/stubs/f3-stack.mjs`) cria uma empresa por spec e projeto, com as pessoas de que o spec precisa,
 * e grava o arquivo da execução (fora do repositório, 0600). As senhas são desta execução e nunca vão para log,
 * traço nem relatório: o login acontece ANTES de o traço começar (os helpers de login/traço são os da F2-J2).
 */
export const F3_ENABLED = process.env.E2E_F3 === "1";
export const F3_SKIP_REASON = "Rode com: npm run e2e:f3 (playwright.f3.config.ts, pilha local)";

const RUN_FILE = join(tmpdir(), "dz23-f3-j2-execucao", "execucao.json");
const EVIDENCE_DIR = process.env.E2E_F3_EVIDENCE;

export type F3Spec = "dre" | "conciliacao" | "cobranca" | "lote" | "acesso" | "legado";
export type F3UserKey = "dono" | "financeiro" | "aprovador" | "vendedor" | "vendedor2" | "contador" | "restrito";
export type F3User = { email: string; name: string; password: string };
export type F3Company = { name: string; tenantId: string; companyId: string; users: Record<F3UserKey, F3User> };
type F3Run = {
  runTag: string; apiUrl: string; appUrl: string; controlUrl: string; companies: Record<string, F3Company>;
  legacy: Record<string, { ids: Record<string, string>; counts: Record<string, number> | null; notMigrated: number }>;
};

export function readRun(): F3Run {
  return registrarSegredos(JSON.parse(readFileSync(RUN_FILE, "utf8")) as F3Run);
}

export function companyFor(spec: F3Spec, testInfo: TestInfo): F3Company & { key: string } {
  const key = `${spec}-${testInfo.project.name}`;
  const company = readRun().companies[key];
  if (!company) throw new Error(`empresa ${key} não está no arquivo da execução`);
  return { ...company, key };
}

/** Porta de controle da pilha (só 127.0.0.1, só o teste). */
export async function control<T = Record<string, unknown>>(page: Page, path: string, body?: Record<string, unknown>): Promise<T> {
  const url = `${readRun().controlUrl}${path}`;
  const response = body === undefined ? await page.request.get(url, { timeout: 180_000 }) : await page.request.post(url, { data: body, timeout: 180_000 });
  const text = await response.text();
  expect(response.ok(), `controle ${path}: HTTP ${response.status()} ${text.slice(0, 300)}`).toBe(true);
  return JSON.parse(text) as T;
}

/** Leitura no banco com o escopo da empresa (papel dz23_app, RLS) — só para achar ids que a tela não mostra. */
export async function dbSelect<T = Record<string, unknown>>(page: Page, companyKey: string, query: string, params: unknown[] = []): Promise<T[]> {
  return (await control<{ rows: T[] }>(page, "/consulta", { company: companyKey, query, params })).rows;
}

export async function runFinanceWorker(page: Page, companyKey: string, job: string, now?: string, force = false) {
  const result = await control<{ code: number; ticks: Array<Record<string, unknown>>; tail: string[] }>(page, "/worker/financeiro", {
    company: companyKey, job, ...(now ? { now } : {}), force,
  });
  expect(result.code, `worker ${job}: ${result.tail.join(" | ").slice(0, 800)}`).toBe(0);
  return result;
}

/** Data local (America/Sao_Paulo) AAAA-MM-DD, com `days` de deslocamento a partir de hoje. */
export function isoDay(days = 0): string {
  const now = new Date(Date.now() + days * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** "2026-12-07" → "07/12/2026". */
export function brDate(iso: string): string {
  return iso.split("-").reverse().join("/");
}

/** Escolhe uma opção de <select> pelo texto visível que contém `text`. */
export async function selectByText(select: Locator, text: string | RegExp) {
  const find = (options: string[]) => options.find((option) => (typeof text === "string" ? option.includes(text) : text.test(option)));
  // As opções chegam da API (categorias, contas): espera até a opção existir.
  await expect.poll(async () => find(await select.locator("option").allTextContents()) !== undefined, { message: `opção "${String(text)}"` }).toBe(true);
  const match = find(await select.locator("option").allTextContents())!;
  await select.selectOption({ label: match });
}

/** Contas bancárias › Nova conta (com saldo inicial e data de abertura), conferindo o cartão. */
export async function createBankAccount(page: Page, input: { name: string; openingBalance: string; openingDate: string; main?: boolean }) {
  await openRouteF3(page, "/dashboard/bancos");
  await page.getByRole("button", { name: "Nova conta" }).click();
  const panel = page.getByRole("dialog", { name: "Nova conta" });
  await panel.getByLabel("Nome da conta").fill(input.name);
  await panel.getByLabel("Saldo inicial").fill(input.openingBalance);
  await panel.getByLabel("Data de abertura").fill(input.openingDate);
  if (input.main) await panel.getByLabel("Conta principal").check();
  await panel.getByRole("button", { name: "Salvar conta" }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole("region", { name: input.name })).toBeVisible();
}

/** Financeiro › Conta a receber / a pagar (à vista ou parcelada a cada N dias), com categoria, pessoa e "já pago". */
export async function createSimpleTitle(page: Page, input: {
  direction: "receber" | "pagar"; description: string; amount: string; dueDate: string; category: string;
  account: string; paidOn?: string; costCenter?: string; party?: string; competence?: string;
  installments?: { count: number; gapDays: number };
}) {
  await openRouteF3(page, "/dashboard/financeiro");
  await page.getByRole("button", { name: input.direction === "receber" ? "Conta a receber" : "Conta a pagar", exact: true }).click();
  const form = page.getByRole("form", { name: input.direction === "receber" ? "Nova conta a receber" : "Nova conta a pagar" });
  if (input.party) {
    await form.getByRole("textbox", { name: input.direction === "receber" ? "Cliente" : "Fornecedor", exact: true }).fill(input.party);
    await form.getByRole("list", { name: input.direction === "receber" ? "Clientes encontrados" : "Fornecedores encontrados" })
      .getByRole("button", { name: new RegExp(input.party, "u") }).first().click();
    await expect(form.getByText(`Escolhido: ${input.party}.`)).toBeVisible();
  }
  await form.getByLabel("Descrição").fill(input.description);
  await form.getByLabel("Valor (R$)").fill(input.amount);
  await form.getByLabel("Competência").fill(input.competence ?? input.dueDate);
  await selectByText(form.getByLabel("Categoria", { exact: true }), input.category);
  if (input.costCenter) await selectByText(form.getByLabel("Centro de custo", { exact: true }), input.costCenter);
  if (input.installments) {
    await form.getByText("Parcelado", { exact: true }).click();
    await form.getByLabel("1º vencimento").fill(input.dueDate);
    await form.getByLabel("Número de parcelas").fill(String(input.installments.count));
    await form.getByLabel("Intervalo").selectOption({ label: "A cada N dias" });
    await form.getByLabel("Dias entre as parcelas").fill(String(input.installments.gapDays));
  } else {
    await form.getByLabel("Vencimento").fill(input.dueDate);
  }
  await selectByText(form.getByLabel("Conta prevista"), input.account);
  if (input.paidOn) {
    await form.getByText("Já está pago").click();
    await form.getByLabel("Pago em").fill(input.paidOn);
    await selectByText(form.getByLabel("Conta do pagamento"), input.account);
  }
  await page.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(form).toBeHidden();
}

/**
 * Cabeçalhos da sessão do app (Authorization e X-Tenant-Id) tirados de um pedido real do navegador — para as poucas
 * chamadas de configuração que não têm tela (registrar o aviso do Pix no PSP).
 */
export async function sessionHeaders(page: Page): Promise<Record<string, string>> {
  const waiting = page.waitForRequest((request) => request.url().includes(":3402/api/") && Boolean(request.headers().authorization));
  await page.reload();
  const headers = (await waiting).headers();
  return { authorization: headers.authorization!, ...(headers["x-tenant-id"] ? { "x-tenant-id": headers["x-tenant-id"] } : {}) };
}

/** Clientes › Novo cliente (pessoa física com CPF e e-mail). */
export async function createPersonCustomer(page: Page, input: { name: string; cpf: string; email: string }) {
  await openRouteF3(page, "/dashboard/contatos?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo cliente" });
  await dialog.getByRole("textbox", { name: "Nome", exact: true }).fill(input.name);
  await dialog.getByRole("textbox", { name: "CPF" }).fill(input.cpf);
  await dialog.getByRole("textbox", { name: "E-mail" }).fill(input.email);
  // Boleto pede endereço do pagador: preenchido à mão (a busca pelo CEP iria a um serviço de fora).
  await dialog.getByRole("button", { name: "Adicionar endereço" }).click();
  const address = dialog.getByRole("group", { name: "Endereço 1 · Principal" });
  await address.getByRole("textbox", { name: "CEP" }).fill("01310-100");
  await address.getByRole("textbox", { name: "Rua" }).fill("Avenida Paulista");
  await address.getByRole("textbox", { name: "Número" }).fill("1000");
  await address.getByRole("textbox", { name: "Bairro" }).fill("Bela Vista");
  await address.getByRole("textbox", { name: "Cidade" }).fill("São Paulo");
  await address.getByRole("combobox", { name: "UF" }).selectOption("SP");
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

async function openRouteF3(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator("h1").first()).toBeVisible();
}

/** Copia traço e vídeo para a pasta de evidências (E2E_F3_EVIDENCE) e grava um resumo. */
export async function saveEvidence(testInfo: TestInfo, name: string, files: string[], summary: Record<string, unknown>) {
  testInfo.annotations.push({ type: "f3-j2", description: JSON.stringify(summary) });
  if (!EVIDENCE_DIR) return;
  const dir = join(EVIDENCE_DIR, `${name}-${testInfo.project.name}`);
  mkdirSync(dir, { recursive: true });
  for (const file of files) if (existsSync(file)) copyFileSync(file, join(dir, file.split(/[\\/]/u).at(-1)!));
  writeFileSync(join(dir, "resumo.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

/** Fecha a lista de erros de tela (nenhum ScreenState de erro durante o spec) e a rede (nada para fora). */
export function expectCleanRun(screenErrors: string[], blocked: string[]) {
  expect(screenErrors, "erro de tela durante o spec").toEqual([]);
  expect(blocked, "pedido para fora da máquina").toEqual([]);
}
