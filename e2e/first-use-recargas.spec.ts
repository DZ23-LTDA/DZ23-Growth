import { expect, test, type Page, type Response } from "@playwright/test";
import { writeFileSync } from "node:fs";

import { menuEntries } from "../src/app/modules/registry";
import { blockExternalNetwork, createPasswordAndLogin, finishOnboarding, randomPassword, signUp, uniqueEmail } from "./helpers/first-use";

/**
 * FECHO-W7: recarregar a página várias vezes é uso normal (a pessoa aperta F5 quando algo demora, a loja tem várias abas e o
 * caixa abertos na mesma sessão). Com o limite antigo, umas 7 recargas em um minuto davam "Muitos pedidos em pouco tempo".
 *
 * Contra o servidor REAL (mesma pilha do primeiro uso, limite padrão do exemplo de ambiente):
 *   1. nenhuma tela do menu pede a mesma leitura duas vezes ao abrir;
 *   2. 15 recargas em menos de um minuto passam sem nenhum 429;
 *   3. a proteção continua: a mesma sessão em disparada recebe 429, com a espera.
 */
const enabled = process.env.E2E_FIRST_USE === "1";
const REPORT = process.env.E2E_RECARGAS_RELATORIO;
const RELOADS = 15;

/** `remaining`/`reset`: a cota da SESSÃO (as rotas com teto próprio, menor, ficam sem esses números). */
interface Call { key: string; status: number; remaining: number; reset: number }

/** Anota os pedidos à API (sem o preflight, que não conta no limite). */
function watchApi(page: Page) {
  const calls: Call[] = [];
  let last = Date.now();
  let pending = 0;
  const isApi = (url: string) => new URL(url).pathname.startsWith("/api/");
  page.on("request", (request) => { if (isApi(request.url())) { pending += 1; last = Date.now(); } });
  const settled = (url: string) => { if (isApi(url)) { pending = Math.max(0, pending - 1); last = Date.now(); } };
  page.on("requestfailed", (request) => settled(request.url()));
  page.on("requestfinished", (request) => settled(request.url()));
  page.on("response", (response: Response) => {
    if (!isApi(response.url()) || response.request().method() === "OPTIONS") return;
    const url = new URL(response.url());
    const headers = response.headers();
    const ownCap = Number(headers["x-ratelimit-limit"] ?? 0) <= 300;
    calls.push({
      key: `${response.request().method()} ${url.pathname}${url.search}`, status: response.status(),
      remaining: ownCap ? Number.NaN : Number(headers["x-ratelimit-remaining"]), reset: ownCap ? 0 : Number(headers["x-ratelimit-reset"]),
    });
  });
  return {
    calls,
    /** Espera a tela parar de pedir. */
    async quiet(quietMs = 1_200) {
      const until = Date.now() + 20_000;
      last = Date.now();
      while (Date.now() < until && (pending > 0 || Date.now() - last < quietMs)) await page.waitForTimeout(100);
    },
  };
}

async function newOwner(page: Page, project: string) {
  const email = uniqueEmail("recargas", project);
  const link = await signUp(page, email, { key: "misto", companyName: "Loja das Recargas" });
  await createPasswordAndLogin(page, link, email, randomPassword());
  const company = page.getByRole("region", { name: "Sua empresa" });
  await company.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }).check();
  await company.getByRole("button", { name: "Continuar" }).click();
  const branch = page.getByRole("region", { name: "Seu ramo" });
  await branch.getByRole("radio", { name: "Comércio e serviços" }).check();
  await branch.getByRole("button", { name: "Continuar" }).click();
  await finishOnboarding(page, "Comércio e serviços");
}

test.describe("FECHO-W7 recargas contra o servidor real", () => {
  test.skip(!enabled, "Rode com: npm run e2e:first-use");

  test("abrir as telas sem pedido repetido, 15 recargas em um minuto e abuso com 429", async ({ page, context }, testInfo) => {
    test.setTimeout(600_000);
    const blocked: string[] = [];
    await blockExternalNetwork(context, blocked);
    await newOwner(page, testInfo.project.name);
    const api = watchApi(page);
    await api.quiet();

    // 1. Cada tela do menu, aberta do zero (o mesmo que recarregar nela).
    const screens: Array<{ tela: string; pedidos: number; repetidos: Record<string, number>; lista: string[] }> = [];
    for (const entry of menuEntries()) {
      const budget = api.calls.findLast((call) => Number.isFinite(call.remaining));
      // A medição sozinha não pode encostar no limite: com pouca folga, espera a janela virar.
      if (budget && budget.remaining < 150) await page.waitForTimeout((budget.reset + 1) * 1_000);
      const from = api.calls.length;
      await page.goto(entry.path);
      await api.quiet();
      const opened = api.calls.slice(from);
      const keys = opened.map((call) => call.key);
      const count = new Map<string, number>();
      // Pedir de novo depois de uma falha é nova tentativa, não repetição (os feriados: a internet é bloqueada neste teste).
      for (const call of opened) if (call.status < 400) count.set(call.key, (count.get(call.key) ?? 0) + 1);
      screens.push({ tela: entry.path, pedidos: keys.length, repetidos: Object.fromEntries([...count].filter(([key, times]) => times > 1 && key.startsWith("GET "))), lista: keys });
    }

    // 2. As 15 recargas, na tela que mais pede, em uma janela inteira só delas.
    const heaviest = [...screens].sort((a, b) => b.pedidos - a.pedidos)[0]!;
    await page.goto(heaviest.tela);
    await api.quiet();
    await page.waitForTimeout(((api.calls.findLast((call) => Number.isFinite(call.remaining))?.reset ?? 60) + 1) * 1_000);
    const before = api.calls.length;
    const startedAt = Date.now();
    for (let index = 0; index < RELOADS; index += 1) {
      await page.reload();
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await api.quiet(400);
    }
    const seconds = (Date.now() - startedAt) / 1_000;
    const reloads = api.calls.slice(before);
    const denied = reloads.filter((call) => call.status === 429);
    await expect(page.getByText(/Muitos pedidos em pouco tempo/u)).toHaveCount(0);

    // 3. Abuso: a mesma sessão em disparada, com o crachá que o próprio app usa.
    let bearer = "";
    page.on("request", (request) => { bearer = request.headers()["authorization"] ?? bearer; });
    await page.reload();
    await expect.poll(() => bearer).toMatch(/^Bearer /u);
    const target = new URL("/api/auth/me", process.env.E2E_FIRST_USE_API_URL ?? "http://localhost:3399").href;
    const flood = { enviados: 0, negado: 0, espera: 0 };
    while (flood.negado === 0 && flood.enviados < 5_000) {
      const answers = await Promise.all(Array.from({ length: 50 }, () => page.request.get(target, { headers: { authorization: bearer } })));
      flood.enviados += answers.length;
      const refused = answers.find((answer) => answer.status() === 429);
      if (refused) { flood.negado = refused.status(); flood.espera = Number(refused.headers()["retry-after"]); }
    }

    const report = {
      projeto: testInfo.project.name, telas: screens,
      recargas: { tela: heaviest.tela, vezes: RELOADS, segundos: seconds, pedidos: reloads.length, negados: denied.length, menorFolga: Math.min(...reloads.map((call) => call.remaining).filter(Number.isFinite)) },
      abuso: flood,
    };
    if (REPORT) writeFileSync(REPORT.replace("{projeto}", testInfo.project.name), `${JSON.stringify(report, null, 2)}\n`);

    expect.soft(Object.fromEntries(screens.filter((screen) => Object.keys(screen.repetidos).length > 0).map((screen) => [screen.tela, screen.repetidos])), "leituras repetidas ao abrir").toEqual({});
    expect.soft(seconds, "as recargas couberam em um minuto").toBeLessThan(60);
    expect.soft(denied.map((call) => call.key), "recarga negada pelo limite").toEqual([]);
    expect(flood.negado, "a sessão em disparada tem de ser barrada").toBe(429);
    expect(flood.espera).toBeGreaterThan(0);
  });
});
