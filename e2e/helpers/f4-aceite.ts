import { expect, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertPrivateFile } from "../../scripts/lib/f4-pilha-guardas.mjs";

import { zipContains } from "./f2-aceite";

import { login as loginF2 } from "./f2-aceite";
import { registrarSegredos, tracoAberto, tracoFechado } from "./traco-aberto";

export { SCREEN_ERROR_SELECTOR, blockExternalNetwork, brlToCents, formatCents, watchScreenErrors } from "./f2-aceite";

/**
 * FIX-O13 (item 15): o vídeo grava o login e a configuração com segredo. Todo campo de segredo é conferido MASCARADO
 * (`type="password"`) antes de digitar — se a tela trocar para texto, o spec falha em vez de gravar o segredo no vídeo.
 */
export async function maskedFill(field: Locator, value: string): Promise<void> {
  await expect(field).toHaveAttribute("type", "password");
  await field.fill(value);
  await expect(field).toHaveAttribute("type", "password");
}

/** Login do app (o do F2), com a senha conferida mascarada antes de digitar (FIX-O13, item 15). */
export async function login(page: Page, user: { email: string; password: string; name?: string }): Promise<void> {
  await page.goto("/auth/login");
  await expect(page.getByRole("textbox", { name: "Senha", exact: true })).toHaveAttribute("type", "password");
  await loginF2(page, user as Parameters<typeof loginF2>[1]);
}

/**
 * F4-J2 — apoio dos specs do critério de pronto da F4 (pilha local do playwright.f4.config.ts). Feito para a M9 reaproveitar
 * (CT-e, MDF-e, NFCom, NFGás, DC-e): empresa sintética, login, configuração fiscal PELA TELA, controle da pilha, traço sem
 * segredo e evidência.
 *
 * A pilha (`e2e/stubs/f4-stack.mjs`) cria uma empresa por spec e projeto, com o CNPJ, a chave do emissor, o certificado A1
 * (arquivo + senha) e as pessoas desta execução, e grava o arquivo da execução (fora do repositório, 0600). Senhas, chave,
 * senha do certificado e CSC nunca vão para log, traço nem relatório: o login e a configuração com segredo acontecem ANTES
 * de o traço começar, e `stopTrace` procura cada segredo dentro do traço.
 */
export const F4_ENABLED = process.env.E2E_F4 === "1";
export const F4_SKIP_REASON = "Rode com: npm run e2e:f4 (playwright.f4.config.ts, pilha local)";

const RUN_FILE = join(tmpdir(), "dz23-f4-j2-execucao", "execucao.json");
const EVIDENCE_DIR = process.env.E2E_F4_EVIDENCE;

export type F4Spec = "venda" | "idempotencia" | "nfse" | "nfsey" | "recebidas" | "reforma" | "acesso";
export type F4UserKey = "dono" | "vendedor" | "contador" | "comprador";
export type F4User = { email: string; name: string; password: string };
export type F4Company = {
  key: string; name: string; tenantId: string; companyId: string; users: Partial<Record<F4UserKey, F4User>>;
  cnpj: string; openNotasKey: string; certificatePassword: string; cscCode: string; certificatePath: string;
};
type F4Run = { runTag: string; apiUrl: string; appUrl: string; controlUrl: string; focusToken: string; companies: Record<string, Omit<F4Company, "key">> };

/**
 * FIX-O13 (item 14): o arquivo da execução (senhas, chaves e certificados SINTÉTICOS) é criado pela pilha numa pasta 0700 e com
 * modo 0600 (`scripts/lib/f4-pilha-guardas.mjs`); aqui, antes de ler, recusa o arquivo aberto para outros usuários (POSIX). No
 * Windows o modo POSIX não existe: a pasta fica no %TEMP% do usuário (perfil dele) e é apagada a cada subida e pela limpeza.
 */
export function readRun(): F4Run {
  // Um ponto de verdade só: a mesma conferência da pilha (`scripts/lib/f4-pilha-guardas.mjs`).
  assertPrivateFile(RUN_FILE);
  return registrarSegredos(JSON.parse(readFileSync(RUN_FILE, "utf8")) as F4Run);
}

export function companyFor(spec: F4Spec | string, testInfo: TestInfo): F4Company {
  const key = `${spec}-${testInfo.project.name}`;
  const company = readRun().companies[key];
  if (!company) throw new Error(`empresa ${key} não está no arquivo da execução`);
  return { ...company, key };
}

export function user(company: F4Company, key: F4UserKey): F4User {
  const found = company.users[key];
  if (!found) throw new Error(`${key} não existe na empresa ${company.key}`);
  return found;
}

/** CSC SINTÉTICO da NFC-e desta empresa (gerado pela pilha nesta execução; nunca vai para o traço). */
export function cscOf(company: F4Company): { id: string; code: string } {
  return { id: "000001", code: company.cscCode };
}

/** Todos os segredos da empresa e da execução (para conferir que não vazaram no traço, na tela nem nas respostas). */
export function secretsOf(company: F4Company): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(company.users).map(([key, value]) => [`senha:${key}`, value!.password])),
    chaveEmissor: company.openNotasKey,
    senhaCertificado: company.certificatePassword,
    csc: cscOf(company).code,
    tokenFocus: readRun().focusToken,
  };
}

/** Porta de controle da pilha (só 127.0.0.1, só o teste). */
export async function control<T = Record<string, unknown>>(page: Page, path: string, body?: Record<string, unknown>): Promise<T> {
  const url = `${readRun().controlUrl}${path}`;
  const response = body === undefined ? await page.request.get(url, { timeout: 240_000 }) : await page.request.post(url, { data: body, timeout: 240_000 });
  const text = await response.text();
  expect(response.ok(), `controle ${path}: HTTP ${response.status()} ${text.slice(0, 300)}`).toBe(true);
  return JSON.parse(text) as T;
}

/** Leitura no banco com o escopo da empresa (papel dz23_app, RLS) — só para o que a tela não mostra. */
export async function dbSelect<T = Record<string, unknown>>(page: Page, company: F4Company, query: string, params: unknown[] = []): Promise<T[]> {
  return (await control<{ rows: T[] }>(page, "/consulta", { company: company.key, query, params })).rows;
}

/**
 * Worker fiscal (`worker:fiscal -- --once --job=… --force`) com o relógio fixo/adiantado só nele. `--force` ignora a marca de
 * frequência da rotina (no ar ela roda a cada poucos minutos; o teste não espera o intervalo).
 */
export async function runFiscalWorker(page: Page, company: F4Company, job: string, now?: string) {
  const result = await control<{ code: number; ticks: Array<Record<string, unknown>>; tail: string[] }>(page, "/worker/fiscal", {
    company: company.key, job, force: true, ...(now ? { now } : {}),
  });
  expect(result.code, `worker fiscal ${job}: ${result.tail.join(" | ").slice(0, 800)}`).toBe(0);
  return result;
}

/** Pedidos de emissão que chegaram aos simuladores com o CNPJ desta empresa. */
export async function issueRequests(page: Page, company: F4Company) {
  return control<{ focus: Array<{ path: string; ref: string | null }>; openNotas: Array<{ path: string; ref: string | null }> }>(page, "/emissoes", { company: company.key });
}

/** F4-FIX-O15 (ONB-T29): o simulador do emissor declara (ou deixa de declarar) o RNTRC do transportador no cofre da empresa. */
export async function setEmitterRntrc(page: Page, company: F4Company, configured: boolean) {
  await control<{ configurado: boolean }>(page, "/emissor/rntrc", { company: company.key, configurado: configured });
}

/** Referência da tentativa (a mesma do backend) e, se pedido, a regra de teste do simulador nela (QUEDA, REJ…). */
export async function forceProviderRule(page: Page, company: F4Company, input: {
  originKind: string; originId: string; type: string; attempt?: number; rule?: string; provider?: "open_notas_br" | "focus_nfe";
}): Promise<string> {
  return (await control<{ reference: string }>(page, "/referencia", { company: company.key, ...input })).reference;
}

export async function startTrace(context: BrowserContext, title: string) {
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false, title });
  tracoAberto(context);
}

/** Encerra o traço e confere que nenhum segredo (senhas, chave do emissor, senha do certificado, CSC, token) foi parar nele. */
export async function stopTrace(context: BrowserContext, testInfo: TestInfo, name: string, company: F4Company): Promise<string> {
  const path = testInfo.outputPath(`${name}.zip`);
  tracoFechado(context);
  await context.tracing.stop({ path });
  const leaked = Object.entries(secretsOf(company)).filter(([, value]) => zipContains(path, value)).map(([key]) => key);
  conferirOuApagar(path, () => expect(leaked, `segredo no traço ${name}`).toEqual([]));
  return path;
}

/** Abre uma rota do app e espera o título da página. */
export async function openRoute(page: Page, path: string) {
  await page.goto(path);
  // Por CSS e não por papel: com um painel modal aberto o fundo fica aria-hidden.
  await expect(page.locator("h1").first()).toBeVisible();
}

/** Copia traço, vídeo e arquivos baixados para a pasta de evidências (E2E_F4_EVIDENCE) e grava um resumo. */
export async function saveEvidence(testInfo: TestInfo, name: string, files: string[], summary: Record<string, unknown>) {
  testInfo.annotations.push({ type: "f4-j2", description: JSON.stringify(summary) });
  if (!EVIDENCE_DIR) return;
  const dir = join(EVIDENCE_DIR, `${name}-${testInfo.project.name}`);
  mkdirSync(dir, { recursive: true });
  for (const file of files) if (existsSync(file)) copyFileSync(file, join(dir, file.split(/[\\/]/u).at(-1)!));
  writeFileSync(join(dir, "resumo.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

/** Escolhe uma opção de <select> pelo texto visível que contém `text`. */
export async function selectByText(select: Locator, text: string | RegExp) {
  const find = (options: string[]) => options.find((option) => (typeof text === "string" ? option.includes(text) : text.test(option)));
  await expect.poll(async () => find(await select.locator("option").allTextContents()) !== undefined, { message: `opção "${String(text)}"` }).toBe(true);
  await select.selectOption({ label: find(await select.locator("option").allTextContents())! });
}

/** Data local (America/Sao_Paulo) AAAA-MM-DD, com `days` de deslocamento a partir de hoje. */
export function isoDay(days = 0): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + days * 86_400_000));
}

export function brDate(iso: string): string {
  return iso.split("-").reverse().join("/");
}
