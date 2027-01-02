import { expect, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { inflateSync } from "node:zlib";

import { login } from "./f4-aceite";
import {
  api, blockExternalNetwork, brl, grid, startTrace, stopTrace, watchCardDataInApi, watchScreenErrors, watchSession, type F5Company, type WorkerResult,
} from "./f5-aceite";
import { registrarSegredos } from "./traco-aberto";

export { api, brl, grid, openRoute, zipEntries } from "./f5-aceite";

/**
 * F6-J2 — apoio dos specs do critério de pronto da F6 (pilha local do playwright.f6.config.ts).
 *
 * A pilha (`e2e/stubs/f6-stack.mjs`) cria a empresa SOB DEMANDA, uma por teste, e grava nela o cenário fechado do plano. As senhas só
 * existem na memória do teste: o login acontece ANTES de o traço começar e `closePeople` procura cada segredo dentro dele.
 */
export const F6_ENABLED = process.env.E2E_F6 === "1";
export const F6_SKIP_REASON = "Rode com: npm run e2e:f6 (playwright.f6.config.ts, pilha local)";
const CONTROL_URL = "http://127.0.0.1:59687";
const APP_URL = "http://localhost:4206";
const EVIDENCE_DIR = process.env.E2E_F6_EVIDENCE;

/** Relógio fixo do plano (seção 5): 21/12/2026 08:00 em Brasília. */
export const PLAN_NOW = "2026-12-21T11:00:00.000Z";
export const REPORTS = "/dashboard/relatorios";
export const reportPath = (key: string) => `${REPORTS}?aba=biblioteca&relatorio=${key}`;

export type F6UserKey = "dono" | "ana" | "parcial" | "conferente" | "financeiro" | "leitor" | "operador" | "vendedor";
export type F6Company = Omit<F5Company, "users"> & { users: Partial<Record<F6UserKey, { id: string; email: string; name: string; password: string }>> };
export type Scenario = Record<"unidade" | "produtoP" | "produtoQ" | "produto1" | "produto2" | "insumo" | "depositoPrincipal" | "depositoU1" | "cc1" | "cc2" | "cliente", string>;

/** Os apoios da F5 leem da empresa só chave, ids, CNPJ e segredos: o formato é o mesmo, mudam só as pessoas. */
export const asF5 = (company: F6Company): F5Company => company as unknown as F5Company;

/** Porta de controle da pilha (só 127.0.0.1, só o teste). */
export async function control<T = Record<string, unknown>>(page: Page, path: string, body: Record<string, unknown> = {}): Promise<T> {
  const response = await page.request.post(`${CONTROL_URL}${path}`, { data: body, timeout: 300_000 });
  const text = await response.text();
  expect(response.ok(), `controle ${path}: HTTP ${response.status()} ${text.slice(0, 300)}`).toBe(true);
  return JSON.parse(text) as T;
}

/** Relógio da API: instante ISO, ou `null` para o real. Cada arquivo declara o seu no `beforeAll`. */
export const setServerClock = (page: Page, now: string | null) => control(page, "/relogio", { now });

export async function newCompany(page: Page, spec: string, testInfo: TestInfo, users: F6UserKey[] = []): Promise<F6Company> {
  const project = testInfo.project.name === "chromium" ? "d" : "m";
  return control<F6Company>(page, "/empresa", { key: `${spec}-${project}-${Date.now().toString(36)}`.slice(0, 48), users: ["dono", ...users] });
}
export const seed = <T = Scenario,>(page: Page, company: F6Company, parte: "principal" | "contratos" | "saude" | "cega" | "devolucoes" | "conversas" | "atendimentos" | "atendimentosNovos" | "nota2027" | "reajuste", options: { conta?: number } = {}) => control<T>(page, "/cenario", { company: company.key, parte, ...options });

/** Leitura no banco com o escopo da empresa (dz23_app, RLS): a conta à mão contra a fonte. */
export async function dbSelect<T = Record<string, unknown>>(page: Page, company: F6Company, query: string, params: unknown[] = []): Promise<T[]> {
  return (await control<{ rows: T[] }>(page, "/consulta", { company: company.key, query, params })).rows;
}
/** Um número inteiro calculado no banco (a consulta devolve a coluna `n`). */
export async function dbNumber(page: Page, company: F6Company, query: string, params: unknown[] = []): Promise<number> {
  return Number((await dbSelect<{ n: string | number }>(page, company, query, params))[0]!.n);
}

/** `npm run worker:relatorios -- --once --job=…` com o relógio pedido só no processo dele. */
export async function runReportsWorker(page: Page, company: F6Company, job: string, now: string): Promise<WorkerResult> {
  const result = await control<WorkerResult>(page, "/worker", { company: company.key, script: "worker:relatorios", job, force: true, now });
  expect(result.code, `worker:relatorios ${job}: ${result.tail.join(" | ").slice(0, 800)}`).toBe(0);
  return result;
}

export type Person = {
  key: F6UserKey; context: BrowserContext; page: Page; phone: boolean; screenErrors: string[]; blocked: string[]; consoleErrors: string[]; badResponses: string[];
  card: ReturnType<typeof watchCardDataInApi>;
};

/**
 * Um navegador por pessoa, na largura do projeto (1280 ou 390 px), com vídeo e traço (guardados só na falha). `now` instala no navegador o MESMO relógio da API
 * (`null` = real). `timezoneId` é o fuso do computador, que nunca pode mandar nas datas da empresa.
 */
export async function openPerson(browser: Browser, testInfo: TestInfo, company: F6Company, key: F6UserKey,
  options: { now?: string | null; timezoneId?: string; width?: 1280 | 390; prepare?: (context: BrowserContext) => Promise<unknown> } = {}): Promise<Person> {
  const phone = options.width ? options.width === 390 : testInfo.project.name === "mobile-chromium";
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 900 };
  const context = await browser.newContext({ viewport, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}), locale: "pt-BR", timezoneId: options.timezoneId ?? "America/Sao_Paulo",
    baseURL: APP_URL, serviceWorkers: "block", acceptDownloads: true, recordVideo: { dir: testInfo.outputPath(`video-${key}`), size: viewport } });
  context.setDefaultTimeout(30_000);
  const now = options.now === undefined ? PLAN_NOW : options.now;
  if (now) await context.clock.install({ time: new Date(now) });
  await options.prepare?.(context);
  const blocked = await blockExternalNetwork(context);
  const page = await context.newPage();
  const screenErrors = await watchScreenErrors(page);
  const card = watchCardDataInApi(page);
  const person: Person = { key, context, page, phone, screenErrors, blocked, card, consoleErrors: [], badResponses: [] };
  page.on("console", (message) => { if (message.type() === "error") person.consoleErrors.push(`${message.text().slice(0, 240)} @ ${message.location().url.replace(APP_URL, "").slice(0, 160)}`); });
  page.on("pageerror", (error) => person.consoleErrors.push(`exceção: ${error.message.slice(0, 240)}`));
  page.on("response", (response) => { if (response.status() >= 400) person.badResponses.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  watchSession(page);
  registrarSegredos(company);
  await login(page, company.users[key]!);
  await startTrace(context, `${testInfo.title} — ${key} (${testInfo.project.name})`);
  return person;
}

/**
 * Fecha cada pessoa: traço sem segredo e sem dado de cartão, nenhuma tela de erro, nada fora da máquina, nenhuma resposta 5xx e nenhum
 * erro no console. `allowed` são as recusas que o PRÓPRIO teste provocou pela tela ("403 /api/…"); o console repete cada uma delas.
 */
export async function closePeople(people: Person[], testInfo: TestInfo, company: F6Company, allowed: RegExp[] = []) {
  const recordings: Array<() => Promise<unknown>> = [];
  for (const [index, person] of people.entries()) {
    await person.card.settle();
    const trace = await stopTrace(person.context, testInfo, `traco-${index + 1}-${person.key}`, asF5(company));
    const videos = person.context.pages().map((page) => page.video());
    await person.context.close();
    recordings.push(() => rm(trace.path, { force: true }), ...videos.map((video) => async () => video?.delete()));
    const permitted = (text: string) => allowed.some((pattern) => pattern.test(text));
    const refusals = person.badResponses.filter((line) => !permitted(line));
    expect.soft(refusals, `resposta 4xx/5xx não esperada para ${person.key}`).toEqual([]);
    const noise = person.consoleErrors.filter((line) => !(allowed.length > 0 && /Failed to load resource/u.test(line)));
    expect.soft(noise, `erro no console de ${person.key}`).toEqual([]);
    expect.soft(person.screenErrors, `tela de erro para ${person.key}`).toEqual([]);
    expect.soft(person.blocked, `pedido para fora da máquina (${person.key})`).toEqual([]);
    expect.soft(person.card.findings, `dado de cartão em resposta da API (${person.key})`).toEqual([]);
  }
  // Traço e vídeo só ficam quando algo reprova (recusa e console de cada pessoa são conferidos até o fim, sem parar na primeira).
  if (testInfo.errors.length === 0) for (const discard of recordings) await discard();
}

export const settings = async (person: Person, company: F6Company, businessTimezone: string) => {
  const done = await api(person.page, "PATCH", `/api/companies/${company.companyId}/settings`, { businessTimezone });
  expect(done.status, JSON.stringify(done.error)).toBe(200);
  await person.page.reload();
};

export type Grant = { resource: string; actions: string[]; ownOnly?: boolean };
/** Perfil personalizado criado e atribuído pela dona, pelas rotas de perfis (as mesmas da tela de acessos). */
export async function assignProfile(owner: Person, company: F6Company, key: F6UserKey, name: string, grants: Grant[], costCenterIds: "all" | string[] = "all") {
  const created = await api<{ profile?: { id: string }; id?: string }>(owner.page, "POST", "/api/access/profiles", { name, grants, scopes: { bankAccountIds: "all", costCenterIds } });
  expect(created.status, JSON.stringify(created.error)).toBeLessThan(300);
  const assigned = await api(owner.page, "PUT", `/api/access/members/${company.users[key]!.id}`, { profileId: created.data.profile?.id ?? created.data.id });
  expect(assigned.status, JSON.stringify(assigned.error)).toBe(200);
}

/** Bytes de uma rota real com a sessão do navegador (repete o último pedido autenticado do app). */
export async function raw(person: Person, path: string): Promise<{ status: number; type: string; body: Buffer }> {
  const [request] = await Promise.all([
    person.page.waitForRequest((candidate) => candidate.url().includes("/api/") && Boolean(candidate.headers().authorization)),
    // Espera o perfil chegar inteiro: navegar com ele em voo cancela o pedido, e a página que está saindo pisca "Não foi possível confirmar o seu acesso".
    person.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/me").then((response) => response.finished()),
    person.page.reload(),
  ]);
  const { authorization, "x-tenant-id": tenant } = request.headers();
  const response = await person.page.request.fetch(`${APP_URL}${path}`, { headers: { authorization: authorization!, ...(tenant ? { "x-tenant-id": tenant } : {}) } });
  return { status: response.status(), type: response.headers()["content-type"] ?? "", body: await response.body() };
}

/** Cartão de um total do relatório (o rótulo é o nome acessível do grupo). */
export const totalCard = (page: Page | Locator, label: string) => page.getByTestId("relatorio-totais").getByRole("group", { name: label, exact: true });
export async function expectTotal(page: Page, label: string, value: string) {
  await expect.poll(async () => (await totalCard(page, label).innerText()).replace(/\s+/gu, " "), { message: `total "${label}"` }).toContain(value);
}
export async function openReport(page: Page, key: string, title: string) {
  await page.goto(reportPath(key));
  await expect(page.getByRole("heading", { level: 2, name: title, exact: true })).toBeVisible();
  await expect(page.getByTestId("relatorio-meta")).toBeVisible();
}
export const reconciles = (page: Page) => expect(page.getByRole("region", { name: "Conferência com a fonte" })).toContainText("O total confere com a fonte: sem diferença.");

/** Linha da tabela (ou cartão, em 390 px) que contém o texto. */
export const rowWith = (page: Page | Locator, table: string, text: string | RegExp) => grid(page, table).rows.filter({ hasText: text });
export const plain = async (target: Locator) => (await target.innerText()).replace(/\s+/gu, " ");

/** J2-D12: a recusa que o painel já explica não aparece de novo no canto da tela (o aviso de erro geral sai junto da resposta; 1 s sobra). */
export async function expectOnlyPanelNotice(page: Page) {
  await expect(page.getByRole("alert").first()).toBeVisible();
  const corner = page.locator('[data-sonner-toast][data-type="error"], [data-sonner-toast][data-type="warning"]');
  for (let turn = 0; turn < 4; turn += 1) {
    expect(await corner.allInnerTexts(), "aviso repetido no canto da tela").toEqual([]);
    await page.waitForTimeout(250);
  }
}
export async function expectNoSideScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), "sem rolagem lateral").toBeLessThanOrEqual(1);
}
/** Foto da tela (e, com `themes`, também no tema claro). Vai para E2E_F6_EVIDENCE ou para a saída do teste. */
export async function shot(person: Person, testInfo: TestInfo, name: string, themes = false) {
  await expectNoSideScroll(person.page);
  const dir = EVIDENCE_DIR ? join(EVIDENCE_DIR, "fotos") : testInfo.outputPath("fotos");
  mkdirSync(dir, { recursive: true });
  const width = person.phone ? 390 : 1280;
  // Sem transição: senão a foto clara sai no meio da troca de cor. Com diálogo aberto, só a janela (a página inteira desloca o fundo).
  await person.page.addStyleTag({ content: "*,*::before,*::after{transition:none!important;animation-duration:0s!important}" });
  const fullPage = await person.page.getByRole("dialog").count() === 0;
  if (fullPage) await person.page.evaluate(() => window.scrollTo(0, 0));
  await person.page.screenshot({ path: join(dir, `${width}-${name}.png`), fullPage });
  if (!themes) return;
  await person.page.evaluate(() => document.documentElement.classList.remove("dark"));
  await person.page.screenshot({ path: join(dir, `${width}-${name}-claro.png`), fullPage });
  await person.page.evaluate(() => document.documentElement.classList.add("dark"));
}
/** Números lidos e contas à mão, para a evidência. */
export function record(testInfo: TestInfo, name: string, value: unknown) {
  const dir = EVIDENCE_DIR ? join(EVIDENCE_DIR, "numeros") : testInfo.outputPath("numeros");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}-${testInfo.project.name}.json`), `${JSON.stringify(value, null, 2)}\n`);
}
export const reaisOf = (cents: number) => brl(cents);

/** Texto de um PDF do servidor: descomprime os fluxos e lê os `<hex> Tj` (o gerador escreve em cp1252, um texto por operador). */
export function pdfText(pdf: Buffer): string {
  const raw = pdf.toString("latin1");
  const parts: string[] = [];
  for (const match of raw.matchAll(/stream\r?\n/gu)) {
    const start = match.index + match[0].length;
    const end = raw.indexOf("endstream", start);
    if (raw.slice(match.index - 3, match.index) === "end" || end < 0) continue;
    let content: string;
    try { content = inflateSync(pdf.subarray(start, end)).toString("latin1"); } catch { continue; }
    for (const text of content.matchAll(/<([0-9a-fA-F]+)> ?Tj/gu)) parts.push(new TextDecoder("windows-1252").decode(Buffer.from(text[1]!, "hex")));
  }
  return parts.join("\n");
}
/** Valores de uma planilha do servidor, linha a linha: número como número, texto como texto. */
export function sheetRows(entries: Map<string, Buffer>, index = 0): Array<Array<string | number>> {
  const decode = (text: string) => text.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'").replace(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code))).replace(/&amp;/gu, "&");
  const texts = (xml: string) => decode([...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gu)].map((item) => item[1]).join(""));
  const shared = [...(entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/gu)].map((item) => texts(item[1]!));
  const sheets = [...entries.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(name)).sort();
  const xml = entries.get(sheets[index]!)!.toString("utf8");
  return [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/gu)].map((row) => [...row[1]!.matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)].map((cell) => {
    const value = /<v>([\s\S]*?)<\/v>/u.exec(cell[2] ?? "")?.[1] ?? "";
    if (cell[1]!.includes('t="s"')) return shared[Number(value)] ?? "";
    if (cell[1]!.includes('t="inlineStr"')) return texts(cell[2] ?? "");
    return value === "" ? "" : Number(value);
  }));
}
