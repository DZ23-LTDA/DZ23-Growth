import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { exigeAlvoExplicito, urlDaApiDoE2E } from "./helpers/alvo-explicito";

// F1-FIX10: fala com a API de produção; sem alvo explícito o e2e local pula este arquivo.
exigeAlvoExplicito();

/**
 * F1-E2 — troca de empresa sem resíduo, no navegador de verdade.
 *
 * Usa um login com vínculo ativo nas empresas A e B do seed da F0 (C3). Nada fica no código:
 *   E2E_SWITCH_EMAIL               e-mail do login com as duas empresas
 *   E2E_SWITCH_PASSWORD(_FILE)     senha (ou arquivo com a senha), lida só do ambiente
 *   E2E_COMPANY_A_NAME / _B_NAME   nomes das empresas como aparecem no seletor
 *   E2E_COMPANY_A_CLIENT           nome de um cliente que existe SÓ na empresa A
 * Sem essas variáveis o teste é pulado (não há servidor nem seed no ambiente).
 */

const apiBaseUrl = urlDaApiDoE2E();

function resolvePassword(): string {
  const direct = process.env.E2E_SWITCH_PASSWORD;
  if (direct) return direct;
  const file = process.env.E2E_SWITCH_PASSWORD_FILE;
  return file ? readFileSync(file, "utf8").trim() : "";
}

const env = {
  email: process.env.E2E_SWITCH_EMAIL ?? "",
  password: resolvePassword(),
  companyA: process.env.E2E_COMPANY_A_NAME ?? "",
  companyB: process.env.E2E_COMPANY_B_NAME ?? "",
  clientOfA: process.env.E2E_COMPANY_A_CLIENT ?? "",
};
const configured = Boolean(env.email && env.password && env.companyA && env.companyB && env.clientOfA);

test.use({ trace: "off" });

async function login(page: Page) {
  await page.context().clearCookies();
  await page.goto("/auth/login", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.getByLabel("E-mail").fill(env.email);
  await page.locator("input#password").fill(env.password);
  await page.getByRole("button", { name: /^entrar$/i }).click();
  await page.waitForURL(/\/(dashboard|select-company)/u, { timeout: 30_000 });
}

/** Garante que a sessão está na empresa pedida, pelo próprio seletor. */
async function ensureCompany(page: Page, name: string) {
  const trigger = page.getByRole("button", { name: /Empresa atual:/u });
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-label"))?.includes(name)) return;
  await switchTo(page, name);
}

async function switchTo(page: Page, name: string) {
  await page.getByRole("button", { name: /Empresa atual:/u }).click();
  const list = page.getByRole("list", { name: "Suas empresas" });
  const search = page.getByRole("searchbox", { name: "Buscar empresa" });
  if (await search.isVisible().catch(() => false)) await search.fill(name);
  const switched = page.waitForResponse(
    (response) => response.url() === `${apiBaseUrl}/api/auth/session/company` && response.request().method() === "POST",
  );
  await list.getByRole("button", { name: new RegExp(name, "u") }).click();
  expect((await switched).status()).toBe(200);
  await expect(page.getByRole("button", { name: new RegExp(`Empresa atual: ${name}`, "u") })).toBeVisible();
}

test.describe("F1-E2 troca de empresa sem resíduo", () => {
  test.skip(!configured, "Defina E2E_SWITCH_* e E2E_COMPANY_* (login com as empresas A e B do seed).");

  test("depois de trocar para B, nada da A aparece — nem na tela, nem na paleta", async ({ page }) => {
    // Registra todo texto que a tela mostrar depois da troca, inclusive no primeiro quadro.
    // Com o cabeçalho ainda na A, a lista da A na tela é legítima (o seletor abre por cima dela): conta todo quadro
    // em que o cabeçalho já não diz A, inclusive o de carregamento.
    await page.addInitScript(({ needle, header }: { needle: string; header: string }) => {
      const w = window as Window & { __e2LeakSeen?: boolean; __e2Watching?: boolean };
      w.__e2LeakSeen = false;
      new MutationObserver(() => {
        if (!w.__e2Watching || document.querySelector(`[aria-label^="${header}"]`)) return;
        if (document.body?.innerText.includes(needle)) w.__e2LeakSeen = true;
      }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    }, { needle: env.clientOfA, header: `Empresa atual: ${env.companyA}` });

    await login(page);
    await ensureCompany(page, env.companyA);

    // Na A, o cliente da A existe e é achado pela paleta.
    // A lista de clientes da A fica aberta na tela antes da troca (o pior caso para resíduo).
    await page.goto("/dashboard/contatos", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("main")).toContainText(env.clientOfA, { timeout: 15_000 });
    await page.keyboard.press("Control+k");
    const paletteA = page.getByRole("dialog");
    await expect(paletteA).toBeVisible();
    await page.keyboard.type(env.clientOfA);
    await expect(paletteA.getByText(env.clientOfA, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");

    await page.evaluate(() => {
      (window as Window & { __e2Watching?: boolean }).__e2Watching = true;
    });
    await switchTo(page, env.companyB);

    await expect(page).toHaveURL(/\/dashboard(?:$|[?#])/u);
    await expect(page.getByRole("main")).not.toContainText(env.clientOfA);
    // Até aqui (troca, primeiro quadro da B e Início carregado) o nome da A não apareceu em
    // lugar nenhum da página. `innerText` não inclui o valor de campos, então o que for digitado
    // na paleta a seguir não conta; o observador para antes disso de qualquer forma.
    const leakSeen = await page.evaluate(() => {
      const w = window as Window & { __e2LeakSeen?: boolean; __e2Watching?: boolean };
      // Recarregar a página apagaria a marca de observação e a conferência passaria sem olhar nada.
      if (!w.__e2Watching) return true;
      w.__e2Watching = false;
      return w.__e2LeakSeen === true;
    });
    expect(leakSeen, "o nome de um cliente da A apareceu na tela durante/depois da troca").toBe(false);

    await page.keyboard.press("Control+k");
    const paletteB = page.getByRole("dialog");
    await expect(paletteB).toBeVisible();
    await page.keyboard.type(env.clientOfA);
    // Dá tempo para a busca responder; mesmo assim nenhum resultado com o cliente da A.
    await page.waitForTimeout(1_500);
    await expect(paletteB.getByRole("option", { name: new RegExp(env.clientOfA, "u") })).toHaveCount(0);

    // Voltar para a A não pode ser bloqueado: a troca é de ida e volta.
    await page.keyboard.press("Escape");
    await switchTo(page, env.companyA);
  });

  test("a troca reemite a sessão (id novo guardado no navegador)", async ({ page }) => {
    await login(page);
    await ensureCompany(page, env.companyA);
    const oldSession = await page.evaluate(() => {
      const raw = localStorage.getItem("dz23.auth");
      return raw ? (JSON.parse(raw) as { state?: { sessionId?: string } }).state?.sessionId ?? null : null;
    });
    await switchTo(page, env.companyB);
    const newSession = await page.evaluate(() => {
      const raw = localStorage.getItem("dz23.auth");
      return raw ? (JSON.parse(raw) as { state?: { sessionId?: string } }).state?.sessionId ?? null : null;
    });
    expect(newSession).not.toBeNull();
    expect(newSession).not.toBe(oldSession);
  });
});
