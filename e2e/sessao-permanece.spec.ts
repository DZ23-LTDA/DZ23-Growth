/*
 * A pessoa continua dentro quando a resposta da renovação do acesso não chega (a página troca, a rede falha, duas
 * abas), e sai quando deve sair (senha trocada, papel trocado, saída, renovação copiada). Servidor real em banco
 * descartável; nada sai da máquina.
 */
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";

import { expect, type BrowserContext, type Page, type Route } from "@playwright/test";

import { test } from "./helpers/jornada";
import { F2_ENABLED, F2_SKIP_REASON, blockExternalNetwork, companyFor, login, openRoute, readRun, type F2User } from "./helpers/f2-aceite";

test.skip(!F2_ENABLED, F2_SKIP_REASON);

const REFRESH = "**/api/auth/refresh";
const HOME = "/dashboard/tarefas";

/** O host do Admin Master é atendido aqui mesmo: o navegador nunca abre o endereço público. */
async function prepare(context: BrowserContext) {
  await blockExternalNetwork(context);
  await context.route(/^https:\/\/adm\./u, (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Admin</title><h1>Host do Admin Master</h1>" }));
}

async function inside(page: Page) {
  await expect(page.locator('body[data-shell-ready="true"]')).toBeAttached();
  await expect(page).not.toHaveURL(/\/auth\/login/u);
  await expect(page.locator("h1").first()).toBeVisible();
}

const atLogin = (page: Page) => expect(page).toHaveURL(/\/auth\/login/u);

type Answer = { status: number; body: string; setCookie: string };

/** Pedido direto ao servidor, fora do navegador: o cookie que ele devolver não chega ao navegador. */
function direct(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(new URL(path, readRun().apiUrl), { method, headers: { ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), setCookie: String(response.headers["set-cookie"] ?? "") }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

const json = (body: unknown) => JSON.stringify(body);
const origin = () => ({ origin: readRun().appUrl, "content-type": "application/json", "user-agent": "outro-programa/1.0" });

/** O servidor recebe e responde, mas a resposta (com o cookie novo) se perde no caminho. */
async function loseAnswer(route: Route, context: BrowserContext): Promise<Answer> {
  const request = route.request();
  // Lido do navegador, e não do pedido: com a página já fora, o pedido não entrega mais o cookie.
  const headers = { ...request.headers(), origin: readRun().appUrl, cookie: `dz23_rt=${await refreshCookie(context)}` };
  const answer = await direct("POST", new URL(request.url()).pathname, headers, request.postData() ?? "");
  await route.abort("connectionreset").catch(() => undefined);
  return answer;
}

async function apiLogin(user: F2User) {
  const answer = await direct("POST", "/api/auth/login", origin(), json({ email: user.email, password: user.password }));
  expect(answer.status).toBe(200);
  const { data } = JSON.parse(answer.body) as { data: { accessToken: string; user: { userId: string } } };
  return { token: data.accessToken, userId: data.user.userId, cookie: /dz23_rt=[^;]*/u.exec(answer.setCookie)![0] };
}

const refreshCookie = async (context: BrowserContext) => (await context.cookies(readRun().apiUrl)).find((cookie) => cookie.name === "dz23_rt")!.value;
const sessionId = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as { state: { sessionId: string } }).state.sessionId);

test.beforeEach(async ({ context }) => prepare(context));

test("volta pelo endereço antigo do Admin Master várias vezes: a pessoa continua dentro", async ({ page }, info) => {
  await login(page, companyFor("orcamento", info).users.dono);
  for (const area of ["visao-geral", "empresas", "usuarios", "planos", "visao-geral", "empresas"]) {
    await page.goto(`/dashboard/administracao/${area}`);
    await page.waitForURL(/^https:\/\/adm\./u);
  }
  for (const path of ["/dashboard", "/dashboard/sofia", HOME]) {
    await page.goto(path);
    await inside(page);
  }
});

test("volta pelo endereço antigo do Admin Master com a página saindo antes de cada resposta: a pessoa continua dentro", async ({ page, context }, info) => {
  await login(page, companyFor("orcamento", info).users.dono);
  const lost: Answer[] = [];
  await page.route(REFRESH, async (route) => { lost.push(await loseAnswer(route, context)); });
  let before = 0;
  // O destino só abre depois que o servidor renovou: a página sai com a resposta perdida, sempre nesta ordem.
  await context.route(/^https:\/\/adm\./u, async (route) => {
    await expect.poll(() => lost.length).toBeGreaterThan(before);
    await route.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Admin</title><h1>Host do Admin Master</h1>" });
  });
  for (const area of ["visao-geral", "empresas", "usuarios"]) {
    before = lost.length;
    await page.goto(`/dashboard/administracao/${area}`);
    await page.waitForURL(/^https:\/\/adm\./u);
  }
  await page.unroute(REFRESH);
  await page.goto("/dashboard");
  await inside(page);
  expect(lost.map((answer) => answer.status)).toEqual(lost.map(() => 200));
});

test("recarregar seis vezes sem esperar a renovação terminar: a pessoa continua dentro", async ({ page }, info) => {
  await login(page, companyFor("orcamento", info).users.dono);
  for (let time = 0; time < 6; time += 1) {
    const asked = page.waitForRequest((request) => request.url().endsWith("/api/auth/refresh"));
    await page.goto(HOME, { waitUntil: "commit" });
    await asked;
  }
  await page.goto(HOME);
  await inside(page);
});

test("a rede perde a resposta em três páginas seguidas: a quarta recebe a mesma resposta e a pessoa continua dentro", async ({ page, context }, info) => {
  await login(page, companyFor("orcamento", info).users.dono);
  const before = await refreshCookie(context);
  const lost: Answer[] = [];
  await page.route(REFRESH, async (route) => { lost.push(await loseAnswer(route, context)); });
  for (let time = 1; time <= 3; time += 1) {
    await page.goto(HOME, { waitUntil: "commit" });
    await expect.poll(() => lost.length).toBeGreaterThanOrEqual(time);
  }
  expect(await refreshCookie(context), "o navegador ainda tem a renovação antiga").toBe(before);
  await page.unroute(REFRESH);
  await page.goto(HOME);
  await inside(page);
  expect(lost.map((answer) => answer.status)).toEqual(lost.map(() => 200));
  expect(new Set(lost.map((answer) => /dz23_rt=([^;]*)/u.exec(answer.setCookie)?.[1])).size, "uma renovação só").toBe(1);
  expect(lost[0]!.setCookie).toContain(await refreshCookie(context));
});

test("a rede perde a resposta e volta na mesma página: ela se recupera sozinha", async ({ page, context }, info) => {
  await login(page, companyFor("orcamento", info).users.dono);
  let lost = 0;
  await page.route(REFRESH, async (route) => {
    lost += 1;
    if (lost <= 2) await loseAnswer(route, context);
    else await route.continue();
  });
  await page.goto(HOME);
  await inside(page);
  await expect.poll(() => lost).toBeGreaterThanOrEqual(3);
  await expect(page.getByRole("button", { name: "Nova tarefa" }).first()).toBeVisible();
});

test("duas abas recarregadas ao mesmo tempo, três vezes: as duas continuam dentro", async ({ page, context }, info) => {
  await login(page, companyFor("orcamento", info).users.dono);
  const other = await context.newPage();
  for (let time = 0; time < 3; time += 1) await Promise.all([page.goto(HOME), other.goto("/dashboard")]);
  await inside(page);
  await inside(other);
});

test("renovação copiada e usada fora do navegador: recusada, e a sessão é encerrada", async ({ page, context }, info) => {
  await login(page, companyFor("contrato", info).users.dono);
  const copied = await refreshCookie(context);
  const id = await sessionId(page);
  await page.goto(HOME);
  await inside(page);
  await expect.poll(() => refreshCookie(context)).not.toBe(copied);
  const stolen = await direct("POST", "/api/auth/refresh", { ...origin(), cookie: `dz23_rt=${copied}` }, json({ sessionId: id }));
  expect(stolen.status).toBe(401);
  expect(stolen.body).toContain("AUTH_REFRESH_REUSED");
  await page.goto(HOME);
  await atLogin(page);
});

test("senha trocada em outro aparelho: este sai na próxima página, e a senha antiga não entra", async ({ page }, info) => {
  const user = companyFor("contrato", info).users.contador;
  await login(page, user);
  const next = `Nova#${randomBytes(9).toString("base64url")}7a`;
  const { token, cookie } = await apiLogin(user);
  const changed = await direct("POST", "/api/auth/password/change", { ...origin(), authorization: `Bearer ${token}`, cookie }, json({ currentPassword: user.password, newPassword: next }));
  expect(changed.status, changed.body).toBe(200);
  await page.goto(HOME);
  await atLogin(page);
  await page.getByRole("textbox", { name: "E-mail" }).fill(user.email);
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(user.password);
  const refused = page.waitForResponse((response) => response.url().endsWith("/api/auth/login"));
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  expect((await refused).status()).toBe(401);
  await atLogin(page);
  await login(page, { ...user, password: next });
});

test("papel trocado pela dona: a pessoa sai na próxima página e entra de novo já com o papel novo", async ({ page }, info) => {
  const { users } = companyFor("contrato", info);
  await login(page, users.vendedor);
  const { userId: target } = await apiLogin(users.vendedor);
  const { token } = await apiLogin(users.dono);
  const changed = await direct("PATCH", `/api/users/${target}/membership`, { ...origin(), authorization: `Bearer ${token}` }, json({ role: "accountant" }));
  expect(changed.status, changed.body).toBe(200);
  await page.goto(HOME);
  await atLogin(page);
  await login(page, users.vendedor);
});

test("sair em uma aba: a outra não volta a entrar com o que ficou guardado", async ({ page, context }, info) => {
  await login(page, companyFor("contrato", info).users.vendedor2);
  const other = await context.newPage();
  await openRoute(other, HOME);
  const [copied, id] = [await refreshCookie(context), await sessionId(page)];
  await page.goto("/dashboard");
  await inside(page);
  await page.getByRole("button", { name: /^Conta de/u }).click();
  await page.getByRole("menuitem", { name: "Sair" }).click();
  await atLogin(page);
  await other.goto(HOME);
  await atLogin(other);
  expect((await direct("POST", "/api/auth/refresh", { ...origin(), cookie: `dz23_rt=${copied}` }, json({ sessionId: id }))).status).toBe(401);
});
