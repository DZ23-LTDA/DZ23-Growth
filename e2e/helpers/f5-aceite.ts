import { expect, type Browser, type BrowserContext, type Locator, type Page, type Response, type TestInfo } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import { cardDataFindings } from "../../scripts/lib/f5-dados-de-cartao.mjs";
import { segredosCurtos, segredosVazados } from "../../scripts/lib/f5-segredos-no-traco.mjs";
import { blockExternalNetwork, formatCents as formatCentsF4, login, watchScreenErrors, type F4Company } from "./f4-aceite";
import { conferirOuApagar } from "../../scripts/ci/artefato-regras.mjs";
import { registrarSegredos, tracoAberto, tracoFechado } from "./traco-aberto";

export { SCREEN_ERROR_SELECTOR, blockExternalNetwork, brlToCents, formatCents, login, maskedFill, openRoute, selectByText, watchScreenErrors } from "./f4-aceite";

/**
 * F5-J2 — apoio dos specs do critério de pronto da F5 (pilha local do playwright.f5.config.ts).
 *
 * A pilha (`e2e/stubs/f5-stack.mjs`) cria a empresa SOB DEMANDA (`newCompany`), uma por spec, projeto e rodada, com o CNPJ, a
 * chave do emissor, o certificado A1 (arquivo + senha), o CSC e as pessoas desta execução. Os segredos só existem na memória do
 * processo do teste: nunca vão para log, traço nem relatório (o login e a configuração com segredo acontecem ANTES de o traço
 * começar, e `stopTrace` procura cada segredo dentro do traço, e dado de cartão nas respostas da API gravadas nele).
 */
export const F5_ENABLED = process.env.E2E_F5 === "1";
export const F5_SKIP_REASON = "Rode com: npm run e2e:f5 (playwright.f5.config.ts, pilha local)";
const CONTROL_URL = "http://127.0.0.1:59587";
const EVIDENCE_DIR = process.env.E2E_F5_EVIDENCE;

/** Valor em reais como a tela escreve, com espaço comum (o `Intl` usa espaço inseparável): para comparar com `innerText`. */
export function brl(cents: number): string {
  return formatCentsF4(cents).replace(/\s/gu, " ");
}

/**
 * Tabela do design system (`DataTable`): `<table>` a partir de 640 px e lista de cartões (`<ul role="list">`) abaixo, com o mesmo nome
 * acessível. `rows` são as linhas da tabela ou os cartões da lista.
 */
export function grid(scope: Page | Locator, name: string): { root: Locator; rows: Locator } {
  const root = scope.getByRole("table", { name, exact: true }).or(scope.getByRole("list", { name, exact: true })).first();
  return { root, rows: root.locator("tbody tr, li") };
}

export type F5UserKey = "dono" | "comprador" | "operador" | "operador2" | "tecnico" | "tecnico2" | "estoquista" | "vendedor";
export type F5User = { email: string; name: string; password: string };
/** Mesmo formato da empresa da F4 (os passos de configuração fiscal da F4 servem sem mudança). */
export type F5Company = Omit<F4Company, "users"> & { users: Partial<Record<F5UserKey, F5User>> };

/** Porta de controle da pilha (só 127.0.0.1, só o teste). */
export async function control<T = Record<string, unknown>>(page: Page, path: string, body?: Record<string, unknown>): Promise<T> {
  const url = `${CONTROL_URL}${path}`;
  const response = body === undefined ? await page.request.get(url, { timeout: 300_000 }) : await page.request.post(url, { data: body, timeout: 300_000 });
  const text = await response.text();
  expect(response.ok(), `controle ${path}: HTTP ${response.status()} ${text.slice(0, 300)}`).toBe(true);
  return JSON.parse(text) as T;
}

/** Empresa nova desta rodada (spec + projeto + carimbo), com as pessoas pedidas. */
export async function newCompany(page: Page, spec: string, testInfo: TestInfo, users: F5UserKey[]): Promise<F5Company> {
  const project = testInfo.project.name === "chromium" ? "d" : "m";
  const key = `${spec}-${project}-${Date.now().toString(36)}`.slice(0, 48);
  return registrarSegredos(await control<F5Company>(page, "/empresa", { key, users: ["dono", ...users.filter((user) => user !== "dono")] }));
}

export function user(company: F5Company, key: F5UserKey): F5User {
  const found = company.users[key];
  if (!found) throw new Error(`${key} não existe na empresa ${company.key}`);
  return found;
}

/** A empresa no formato da F4 (para `connectSecrets`, que só lê CNPJ, chave, certificado e CSC). */
export function asF4(company: F5Company): F4Company {
  return company as unknown as F4Company;
}

export function secretsOf(company: F5Company): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(company.users).map(([key, value]) => [`senha:${key}`, value!.password])),
    chaveEmissor: company.openNotasKey,
    senhaCertificado: company.certificatePassword,
    csc: company.cscCode,
  };
}

/** Leitura no banco com o escopo da empresa (papel dz23_app, RLS) — só para o que a tela não mostra. */
export async function dbSelect<T = Record<string, unknown>>(page: Page, company: F5Company, query: string, params: unknown[] = []): Promise<T[]> {
  return (await control<{ rows: T[] }>(page, "/consulta", { company: company.key, query, params })).rows;
}

export type WorkerResult = { code: number; ticks: Array<Record<string, unknown>>; tail: string[] };

/** Rotina de um worker (`--once --job=… --force`), com o relógio fixo `now` só no processo dele. */
export async function runWorker(page: Page, company: F5Company, script: "worker:operacoes" | "worker:fiscal" | "worker:financeiro", job: string, now?: string): Promise<WorkerResult> {
  const result = await control<WorkerResult>(page, "/worker", { company: company.key, script, job, force: true, ...(now ? { now } : {}) });
  expect(result.code, `${script} ${job}: ${result.tail.join(" | ").slice(0, 800)}`).toBe(0);
  return result;
}

/** O tick do worker de operações (a linha JSON `operacoes.tick`). */
export function operationsTick(result: WorkerResult): Record<string, unknown> {
  const tick = result.ticks.find((line) => line.event === "operacoes.tick");
  expect(tick, "linha operacoes.tick do worker").toBeTruthy();
  return tick!;
}

/** Hoje às 12:00 em Brasília (15:00Z): relógio fixo dos workers cuja rotina só roda depois das 06:00. */
export function middayToday(): string {
  return `${isoDay(0)}T15:00:00.000Z`;
}

/** Data local (America/Sao_Paulo) AAAA-MM-DD, com `days` de deslocamento a partir de hoje. */
export function isoDay(days = 0): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + days * 86_400_000));
}

export function brDate(iso: string): string {
  return iso.split("-").reverse().join("/");
}

/** Lê todas as entradas de um zip (o traço do Playwright). */
export function zipEntries(path: string): Map<string, Buffer> {
  const zip = readFileSync(path);
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error(`zip inválido: ${path}`);
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Respostas da API (`/api/…`) gravadas no traço: o arquivo `*.network` lista as trocas e aponta o corpo pelo sha1 em
 * `resources/`. Devolve o texto de cada corpo (para procurar segredo e dado de cartão).
 */
export function apiBodiesInTrace(entries: Map<string, Buffer>): Array<{ url: string; body: string }> {
  const bodies: Array<{ url: string; body: string }> = [];
  for (const [name, content] of entries) {
    if (!name.endsWith(".network")) continue;
    for (const line of content.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let event: { snapshot?: { request?: { url?: string }; response?: { content?: { _sha1?: string } } } };
      try { event = JSON.parse(line); } catch { continue; }
      const url = event.snapshot?.request?.url ?? "";
      const sha1 = event.snapshot?.response?.content?._sha1;
      if (!url.includes("/api/") || !sha1) continue;
      const body = entries.get(`resources/${sha1}`);
      if (body) bodies.push({ url, body: body.toString("utf8") });
    }
  }
  return bodies;
}

export async function startTrace(context: BrowserContext, title: string) {
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false, title });
  tracoAberto(context);
}

/**
 * Encerra o traço e confere que (1) nenhum segredo da empresa foi parar nele e (2) nenhuma resposta da API gravada nele tem dado
 * de cartão (número que passa no Luhn, CVV, trilha). Devolve o caminho e quantas respostas da API foram conferidas.
 */
export async function stopTrace(context: BrowserContext, testInfo: TestInfo, name: string, company: F5Company): Promise<{ path: string; apiResponses: number }> {
  const path = testInfo.outputPath(`${name}.zip`);
  tracoFechado(context);
  await context.tracing.stop({ path });
  const bodies = conferirOuApagar(path, () => {
    const entries = zipEntries(path);
    const secrets = secretsOf(company);
    // F5-J2D (triagem T8): valor vazio ou curto "casa" com tudo e não dá para conferir. JUNCAO-O11 (TRIAGEM-J2BE T5): em vez de pular
    // calado (falso negativo), falha alto com o NOME do segredo curto.
    expect(segredosCurtos(secrets), `segredo curto demais para conferir no traço ${name}`).toEqual([]);
    const leaked = segredosVazados(secrets, entries.values());
    expect(leaked, `segredo no traço ${name}`).toEqual([]);
    const bodies = apiBodiesInTrace(entries);
    // F5-J2D (triagem T7): sem nenhuma resposta da API no traço a trava de cartão seria vazia (parser quebrado passaria calado).
    expect(bodies.length, `respostas da API no traço ${name}`).toBeGreaterThan(0);
    const cardData = bodies.flatMap(({ url, body }) => cardDataFindings(body).map((finding) => `${new URL(url).pathname}: ${finding.kind}`));
    expect(cardData, `dado de cartão em resposta da API gravada no traço ${name}`).toEqual([]);
    return bodies;
  });
  return { path, apiResponses: bodies.length };
}

/**
 * Grava, durante o teste, o corpo de cada resposta JSON da API (`/api/…`) e procura dado de cartão nele (o traço cobre o mesmo
 * depois; aqui vale também para o que acontece antes de o traço começar). Devolve a lista de achados (só caminho e tipo).
 */
export function watchCardDataInApi(page: Page): { findings: string[]; responses: () => number; settle: () => Promise<void> } {
  const findings: string[] = [];
  // F5-J2D (triagem T7): cada leitura de corpo fica guardada; `settle` espera todas antes de conferir os achados.
  const pending: Array<Promise<void>> = [];
  let count = 0;
  page.on("response", (response: Response) => {
    const url = response.url();
    if (!url.includes("/api/") || !(response.headers()["content-type"] ?? "").includes("json")) return;
    // Corpo que não dá para ler (redirecionamento, página fechada) não conta como conferido; o traço confere o mesmo depois.
    pending.push(response.text().then((body) => {
      count += 1;
      for (const finding of cardDataFindings(body)) findings.push(`${new URL(url).pathname}: ${finding.kind}`);
    }, () => undefined));
  });
  return { findings, responses: () => count, settle: async () => { await Promise.allSettled(pending); } };
}

/** Passo 6: nem segredo da empresa nem dado de cartão nos logs da API, dos workers e nos pedidos à maquininha simulada. */
export async function expectCleanLogs(page: Page, company: F5Company) {
  const secrets = await control<{ linhas: number; encontrados: string[] }>(page, "/segredos-no-log", { company: company.key });
  expect(secrets.linhas).toBeGreaterThan(0);
  expect(secrets.encontrados, "segredo no log da API/workers").toEqual([]);
  const card = await control<{ linhas: number; achados: Array<{ kind: string; antes: string }> }>(page, "/cartao-no-log", {});
  // F5-J2D (triagem T7): sem linha lida, "nenhum achado" não prova nada.
  expect(card.linhas, "linhas de log vasculhadas atrás de dado de cartão").toBeGreaterThan(0);
  expect(card.achados.map((finding) => `${finding.kind} depois de "${finding.antes}"`), "dado de cartão no log da API/workers/maquininha").toEqual([]);
  return { secrets, card };
}

/** Copia traço, vídeo e arquivos para a pasta de evidências (E2E_F5_EVIDENCE) e grava um resumo. */
export async function saveEvidence(testInfo: TestInfo, name: string, files: string[], summary: Record<string, unknown>) {
  testInfo.annotations.push({ type: "f5-j2", description: JSON.stringify(summary) });
  if (!EVIDENCE_DIR) return;
  const dir = join(EVIDENCE_DIR, `${name}-${testInfo.project.name}`);
  mkdirSync(dir, { recursive: true });
  for (const file of files) if (existsSync(file)) copyFileSync(file, join(dir, file.split(/[\\/]/u).at(-1)!));
  writeFileSync(join(dir, "resumo.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

/** Chave de repetição para chamadas de API feitas pelo próprio teste (16–128). */
export function idempotencyKey(label: string): string {
  return `e2e-f5-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`.slice(0, 120);
}

const sessions = new WeakMap<Page, { origin: string; headers: Record<string, string> }>();

/** Guarda a sessão que o próprio app usa (cabeçalhos Authorization e X-Tenant-Id do último pedido à API) para `api`. */
export function watchSession(page: Page) {
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return;
    const headers = request.headers();
    if (!headers.authorization) return;
    sessions.set(page, { origin: url.origin, headers: { authorization: headers.authorization, ...(headers["x-tenant-id"] ? { "x-tenant-id": headers["x-tenant-id"] } : {}) } });
  });
}

/**
 * Chamada à API com a sessão do navegador (a do último pedido do app), só para o que a tela não oferece (cada uso está no README:
 * modelo de checklist da OS e a natureza da operação da venda nascida da OS). Devolve status e o `data` do envelope.
 */
export async function api<T = unknown>(page: Page, method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: unknown): Promise<{ status: number; data: T; error?: { code?: string; message?: string } }> {
  const session = sessions.get(page);
  if (!session) throw new Error("sem sessão do app: chame watchSession(page) antes do login");
  const response = await page.request.fetch(`${session.origin}${path}`, {
    method, headers: { ...session.headers, "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { data: body }),
  });
  const text = await response.text();
  const parsed = (text ? JSON.parse(text) : {}) as { data?: T; error?: { code?: string; message?: string } };
  // Envelope `{ success, data }` na maioria das rotas; algumas (fiscal da F4) devolvem o corpo direto.
  const data = (parsed.data !== undefined ? parsed.data : parsed) as T;
  return { status: response.status(), data, ...(parsed.error ? { error: parsed.error } : {}) };
}
export type Actor = { key: F5UserKey; user: F5User; context: BrowserContext; page: Page; screenErrors: string[]; blocked: string[]; card: ReturnType<typeof watchCardDataInApi> };

/**
 * Um navegador (contexto) por pessoa, com vídeo, a rede de fora bloqueada e o login feito ANTES do traço (a senha digitada nunca
 * entra no traço). As opções do projeto (390 px no celular, fuso, idioma, service worker bloqueado) valem para todos.
 */
export async function openActor(browser: Browser, testInfo: TestInfo, company: F5Company, key: F5UserKey, options: { phone?: boolean } = {}): Promise<Actor> {
  // `phone`: a pessoa usa o celular (390 px, toque) em qualquer projeto — o técnico na OS (plano J2, passo 4).
  const use = options.phone
    ? { ...testInfo.project.use, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.625,
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36" }
    : testInfo.project.use;
  const context = await browser.newContext({
    ...(use.viewport ? { viewport: use.viewport } : {}),
    ...(use.userAgent ? { userAgent: use.userAgent } : {}),
    ...(use.deviceScaleFactor ? { deviceScaleFactor: use.deviceScaleFactor } : {}),
    ...(use.isMobile !== undefined ? { isMobile: use.isMobile } : {}),
    ...(use.hasTouch !== undefined ? { hasTouch: use.hasTouch } : {}),
    locale: "pt-BR", timezoneId: "America/Sao_Paulo", baseURL: "http://localhost:4196", serviceWorkers: "block", acceptDownloads: true,
    recordVideo: { dir: testInfo.outputPath(`video-${key}`), size: use.viewport ?? { width: 1280, height: 900 } },
  });
  context.setDefaultTimeout(30_000);
  const blocked = await blockExternalNetwork(context);
  const page = await context.newPage();
  const screenErrors = await watchScreenErrors(page);
  const card = watchCardDataInApi(page);
  watchSession(page);
  const person = user(company, key);
  await login(page, person);
  return { key, user: person, context, page, screenErrors, blocked, card };
}

/** Liga o traço de cada pessoa (depois de todos os logins e segredos). */
export async function startTraces(actors: Actor[], testInfo: TestInfo) {
  for (const actor of actors) await startTrace(actor.context, `${testInfo.title} — ${actor.key} (${testInfo.project.name})`);
}

/**
 * Fecha cada pessoa: encerra o traço (sem segredo e sem dado de cartão nas respostas da API), fecha o contexto (o vídeo é gravado)
 * e confere que nenhuma tela de erro apareceu, nada saiu da máquina e nenhuma resposta da API teve dado de cartão.
 */
export async function closeActors(actors: Actor[], testInfo: TestInfo, company: F5Company, name: string) {
  const files: string[] = [];
  const summary: Record<string, unknown> = {};
  for (const actor of actors) {
    // F5-J2D (triagem T7): espera as leituras de corpo pendentes antes de conferir os achados (e antes de fechar o contexto).
    await actor.card.settle();
    const trace = await stopTrace(actor.context, testInfo, `${name}-${actor.key}`, company);
    const video = actor.page.video();
    await actor.context.close();
    files.push(trace.path);
    if (video) files.push(await video.path());
    summary[actor.key] = { respostasDaApiNoTraco: trace.apiResponses, respostasDaApiConferidas: actor.card.responses() };
    expect(actor.screenErrors, `tela de erro para ${actor.key}`).toEqual([]);
    expect(actor.blocked, `pedido para fora da máquina (${actor.key})`).toEqual([]);
    expect(actor.card.findings, `dado de cartão em resposta da API (${actor.key})`).toEqual([]);
  }
  return { files, summary };
}
/**
 * Troca de pessoa NO MESMO aparelho (a dona chega ao caixa do operador): encerra o traço da pessoa anterior (com as conferências
 * de segredo e de dado de cartão), sai (cookies e sessão do app; o que o aparelho guarda do Caixa — último turno, fila offline —
 * fica), entra com a outra pessoa FORA do traço e liga um traço novo. Devolve o arquivo do traço encerrado.
 */
export async function switchUserOnDevice(actor: Actor, company: F5Company, key: F5UserKey, testInfo: TestInfo, name: string): Promise<string> {
  const trace = await stopTrace(actor.context, testInfo, `${name}-${actor.key}`, company);
  await actor.context.clearCookies();
  await actor.page.evaluate(() => localStorage.removeItem("dz23.auth"));
  const person = user(company, key);
  await login(actor.page, person);
  actor.key = key;
  actor.user = person;
  await startTrace(actor.context, `${testInfo.title} — ${key} no aparelho (${testInfo.project.name})`);
  return trace.path;
}