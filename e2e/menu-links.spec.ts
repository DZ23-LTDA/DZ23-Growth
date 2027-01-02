import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "./helpers/jornada";
import { PRESET_PROFILES } from "../backend/api/src/access-control/presets";
import { BUSINESS_BRANCHES } from "../backend/shared/src/business-branch";
import { BRANCH_PROFILES, splitMenu } from "../src/app/modules/branch-profiles";
import { menuEntries } from "../src/app/modules/registry";
import type { ModuleEntry } from "../src/app/modules/types";
import { openRoute, type OwnerBranch } from "./helpers/owner-session";
import { routeAccessDenials } from "./helpers/access-denials";
import { routeRealContract } from "./helpers/real-contract";
import { routeSampleData } from "./helpers/sample-data";
import { preparePersonaSession, presetOf, type Persona } from "./helpers/seller-session";

/**
 * F1-J1 — links do menu e nenhuma rota em branco.
 *
 * Para cada ramo (comércio, serviços, indústria, misto) × pessoa (dono, vendedor, contador) da
 * empresa A, com o acesso efetivo do perfil pronto (`PRESET_PROFILES`, a mesma matriz que o
 * servidor grava):
 *   - o menu principal mostra só os itens do ramo que a pessoa pode ver; o grupo "Mais" traz o resto
 *     do que ela pode ver (decisão da dona, 08/12/2026); principal + "Mais" = tudo que ela pode ver
 *     (desktop: menu lateral; 390 px: a gaveta "Mais" e a barra de atalhos);
 *   - clicar em cada item leva ao `path` do registro, com exatamente um `h1` visível e um `main`
 *     com texto além do `h1` (ou um `ScreenState` com ação);
 *   - nenhum erro no console, nenhuma exceção na página e nenhuma resposta 5xx;
 *   - item sem permissão não aparece e a rota digitada à mão mostra "Sem permissão".
 *
 * A API simulada é a da I2/I3 (`helpers/owner-session.ts`, `seller-session.ts`, `sample-data.ts`),
 * com os três endpoints que ela devolve como 503 trocados pelo contrato real de uma empresa vazia
 * (`helpers/real-contract.ts`): o aceite pede zero 5xx, e a stack local responde 200 neles.
 *
 * F1-FIX9: a API simulada responde 403 nas leituras fora do perfil (`helpers/access-denials.ts`),
 * como o servidor; tela do menu nunca pode virar "sem permissão" inteira para quem a vê no menu
 * (o Financeiro e o Contador abrem Relatórios com as seções do financeiro).
 *
 * Relatório opcional em JSONL (`E2E_MENU_LINKS_REPORT`) para a evidência.
 */

const enabled = process.env.E2E_MENU_LINKS === "1";
const apiUrl = process.env.E2E_MENU_LINKS_API_URL ?? "";
const reportFile = process.env.E2E_MENU_LINKS_REPORT;
const PERSONAS: readonly Persona[] = ["dono", "vendedor", "contador", "financeiro", "comprador", "operador_caixa", "tecnico", "estoquista",
  // F6-J1: quem só lê e o Financeiro com centro de custo também abrem Relatórios.
  "somente_leitura", "financeiro_centro_custo"];
const BRANCHES: readonly OwnerBranch[] = BUSINESS_BRANCHES;
const FORBIDDEN_TITLE = "Sem permissão para ver esta tela";

/** O que a pessoa pode ver, pela mesma matriz que o servidor usa (o dono vê tudo). */
function canView(persona: Persona, entry: ModuleEntry): boolean {
  if (entry.access.everyMember) return true;
  if (persona === "dono") return true;
  // `orResources`: o item abre para quem vê qualquer um dos recursos (Financeiro: receber OU pagar; o Comprador só paga).
  const resources: readonly string[] = [entry.access.resource, ...(entry.access.orResources ?? [])];
  return PRESET_PROFILES[presetOf(persona)].grants.some(
    (grant) => resources.includes(grant.resource) && grant.actions.includes("view"),
  );
}

interface Problems {
  console: string[];
  serverErrors: string[];
  /** F1-FIX9: leituras negadas (403) pela API simulada. Vão para o relatório; não são erro da tela. */
  forbidden: string[];
}

/** Escuta console, exceções e respostas 5xx desde o começo do teste. */
function watch(page: Page): Problems {
  const problems: Problems = { console: [], serverErrors: [], forbidden: [] };
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // O Chromium registra toda resposta 403 como "Failed to load resource". A resposta em si é
    // conferida pelo evento "response" abaixo; aqui ela não conta como erro da tela.
    if (/^Failed to load resource: the server responded with a status of 403 /u.test(message.text())) return;
    problems.console.push(message.text());
  });
  page.on("pageerror", (error) => problems.console.push(`exceção: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() === 403) problems.forbidden.push(`403 ${response.request().method()} ${new URL(response.url()).pathname}`);
    if (response.status() >= 500) problems.serverErrors.push(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`);
  });
  return problems;
}

/**
 * Texto dos `h1` visíveis agora (para saber quando a tela anterior saiu). Vazio quando o clique
 * leva ao endereço em que a pessoa já está: aí a tela não troca e não há o que esperar sair.
 */
async function visibleH1Text(page: Page, target: string): Promise<string> {
  if (new URL(page.url()).pathname === target) return "";
  return page.evaluate(() =>
    Array.from(document.querySelectorAll("h1"))
      .filter((h1) => h1.getBoundingClientRect().height > 0)
      .map((h1) => (h1.textContent ?? "").trim())
      .join(" | "),
  );
}

/**
 * Espera a tela nova assentar depois de um clique. Navegação dentro do app não troca de documento,
 * então `waitForLoadState` volta na hora e a tela anterior pode continuar pintada por um instante
 * (a rota nova carrega sob demanda). Vale só quando: o `h1` visível já não é o da tela anterior,
 * nada está com `aria-busy`, o `main` tem conteúdo e o DOM fica 800 ms sem mudar. Se isso não
 * acontecer em 20 s, a conferência segue e acusa o que estiver na tela (em branco, por exemplo).
 */
async function settle(page: Page, previousH1: string): Promise<void> {
  await page.locator("main, [role='main']").first().waitFor({ state: "visible", timeout: 30_000 });
  await page
    .waitForFunction(
      (previous) =>
        new Promise<boolean>((resolve) => {
          const ready = () => {
            if (document.querySelectorAll('[aria-busy="true"]').length > 0) return false;
            const main = document.querySelector("main, [role='main']");
            if (!main || (main.textContent ?? "").trim().length === 0) return false;
            const h1 = Array.from(document.querySelectorAll("h1"))
              .filter((element) => element.getBoundingClientRect().height > 0)
              .map((element) => (element.textContent ?? "").trim())
              .join(" | ");
            return previous === "" || h1 !== previous;
          };
          let timer = 0;
          const observer = new MutationObserver(() => {
            window.clearTimeout(timer);
            timer = window.setTimeout(done, 800);
          });
          const done = () => {
            observer.disconnect();
            resolve(ready());
          };
          observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
          timer = window.setTimeout(done, 800);
        }),
      previousH1,
      { timeout: 20_000, polling: 100 },
    )
    .catch(() => undefined);
}

interface ScreenCheck {
  path: string;
  h1Count: number;
  h1Text: string;
  mainTextBeyondH1: number;
  screenStateWithAction: boolean;
  crashed: boolean;
}

/** Lê a tela atual: `h1` visíveis, texto do `main` fora do `h1` e se há um estado com ação. */
async function inspect(page: Page): Promise<ScreenCheck> {
  return page.evaluate(() => {
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const h1s = Array.from(document.querySelectorAll("h1")).filter(visible);
    const main = document.querySelector("main, [role='main']");
    let beyond = 0;
    let stateWithAction = false;
    if (main) {
      const clone = main.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("h1").forEach((h1) => h1.remove());
      beyond = (clone.innerText || clone.textContent || "").replace(/\s+/gu, " ").trim().length;
      stateWithAction = Array.from(main.querySelectorAll("[role='status'], [role='alert']")).some(
        (state) => visible(state) && state.querySelector("a[href], button") !== null,
      );
    }
    return {
      path: window.location.pathname,
      h1Count: h1s.length,
      h1Text: h1s.map((h1) => (h1.textContent ?? "").trim()).join(" | "),
      mainTextBeyondH1: beyond,
      screenStateWithAction: stateWithAction,
      crashed: document.querySelector("details pre") !== null,
    };
  });
}

function report(testInfo: TestInfo, line: Record<string, unknown>) {
  if (!reportFile) return;
  mkdirSync(dirname(reportFile), { recursive: true });
  appendFileSync(reportFile, `${JSON.stringify({ project: testInfo.project.name, ...line })}\n`);
}

/** Confere a tela aberta por um item do menu e zera os problemas para o próximo item. */
async function expectScreen(page: Page, entry: ModuleEntry, problems: Problems, via: string, testInfo: TestInfo, meta: Record<string, unknown>, previousH1: string) {
  await expect(page).toHaveURL((url) => url.pathname === entry.path);
  await settle(page, previousH1);
  // F1-FIX12 (auditoria DeepSeek do FIX9, ALTO): "Carregando…" conta como texto além do h1, então
  // uma tela presa carregando passava. Toda chamada é respondida pela simulação; a tela tem de sair
  // do carregando dentro do tempo do expect.
  await expect(page.locator("main, [role='main']").getByText(/^Carregando/u), `${entry.label}: a tela não pode ficar em "Carregando"`).toHaveCount(0);
  const check = await inspect(page);
  const seen = { console: [...problems.console], serverErrors: [...problems.serverErrors], forbidden: [...new Set(problems.forbidden)] };
  problems.console.length = 0;
  problems.serverErrors.length = 0;
  problems.forbidden.length = 0;
  report(testInfo, { ...meta, via, id: entry.id, ...check, ...seen });

  expect(check.path, `${entry.label}: URL igual ao path do registro`).toBe(entry.path);
  expect(check.crashed, `${entry.label}: a tela quebrou`).toBe(false);
  expect(check.h1Count, `${entry.label}: exatamente um h1 visível (achados: "${check.h1Text}")`).toBe(1);
  expect(
    check.mainTextBeyondH1 > 0 || check.screenStateWithAction,
    `${entry.label}: main com texto além do h1 ou um estado com ação`,
  ).toBe(true);
  expect(await page.getByText(FORBIDDEN_TITLE).count(), `${entry.label}: tela do menu não pode virar "sem permissão"`).toBe(0);
  expect(seen.console, `${entry.label}: nenhum erro no console`).toEqual([]);
  expect(seen.serverErrors, `${entry.label}: nenhuma resposta 5xx`).toEqual([]);
}

async function hrefsIn(scope: Locator): Promise<string[]> {
  const hrefs = await scope.locator("a[href]").evaluateAll((links) =>
    links.map((link) => new URL((link as HTMLAnchorElement).href).pathname),
  );
  return [...new Set(hrefs)].sort();
}

test.describe("F1-J1 links do menu e nenhuma rota em branco", () => {
  test.skip(!enabled || !apiUrl, "Rode com: npx playwright test -c playwright.menu-links.config.ts");

  for (const persona of PERSONAS) {
    for (const branch of BRANCHES) {
      const allowed = menuEntries().filter((entry) => canView(persona, entry));
      const denied = menuEntries().filter((entry) => !canView(persona, entry));

      test(`${persona} · ${branch}: cada item do menu abre uma tela com conteúdo`, async ({ context, page }, testInfo) => {
        const mobile = testInfo.project.name === "mobile-chromium";
        const meta = { persona, branch };
        const external = await preparePersonaSession(context, apiUrl, persona, branch);
        await routeSampleData(context, apiUrl);
        await routeRealContract(context, apiUrl, persona);
        await routeAccessDenials(context, apiUrl, persona);
        const problems = watch(page);
        await openRoute(page, "/dashboard");
        expect(problems.console, "nenhum erro no console ao abrir o Início").toEqual([]);
        expect(problems.serverErrors, "nenhuma resposta 5xx ao abrir o Início").toEqual([]);
        const expectedPaths = allowed.map((entry) => entry.path).sort();
        const split = splitMenu(allowed, BRANCH_PROFILES[branch], []);
        const mainPaths = split.main.map((item) => item.entry.path).sort();
        const morePaths = new Set(split.more.map((item) => item.entry.path));
        /** Abre o grupo "Mais" do menu dado, se ainda estiver recolhido. */
        const openMore = async (scope: Locator) => {
          const button = scope.getByRole("button", { name: "Mais", exact: true });
          if ((await button.count()) > 0 && (await button.getAttribute("aria-expanded")) === "false") await button.click();
        };

        if (!mobile) {
          const menu = page.getByRole("navigation", { name: "Menu principal" });
          await expect(menu).toBeVisible();
          expect(await hrefsIn(menu), "o menu principal mostra só os itens do ramo que a pessoa pode ver").toEqual(mainPaths);
          await openMore(menu);
          expect(await hrefsIn(menu), "principal + Mais = tudo que a pessoa pode ver").toEqual(expectedPaths);
          for (const entry of allowed) {
            await test.step(`menu lateral → ${entry.label}`, async () => {
              const before = await visibleH1Text(page, entry.path);
              if (morePaths.has(entry.path)) await openMore(menu);
              await menu.locator(`a[href="${entry.path}"]`).first().click();
              await expectScreen(page, entry, problems, "menu", testInfo, meta, before);
            });
          }
        } else {
          const bar = page.getByRole("navigation", { name: "Atalhos" });
          await expect(bar).toBeVisible();
          const shortcuts = await hrefsIn(bar);
          expect(shortcuts.length, "a barra de atalhos mostra itens").toBeGreaterThan(0);
          for (const path of shortcuts) {
            expect(mainPaths, `atalho ${path} só aparece se é do ramo e a pessoa pode ver`).toContain(path);
          }

          let checkedDrawer = false;
          for (const entry of allowed) {
            await test.step(`gaveta "Mais" → ${entry.label}`, async () => {
              const before = await visibleH1Text(page, entry.path);
              await bar.getByRole("button", { name: "Mais" }).click();
              const drawer = page.getByRole("dialog");
              const drawerMenu = drawer.getByRole("navigation", { name: "Menu principal" });
              await expect(drawerMenu).toBeVisible();
              if (!checkedDrawer) {
                expect(await hrefsIn(drawerMenu), "a gaveta mostra o menu principal do ramo").toEqual(mainPaths);
                await openMore(drawerMenu);
                expect(await hrefsIn(drawerMenu), "gaveta: principal + Mais = tudo que a pessoa pode ver").toEqual(expectedPaths);
                checkedDrawer = true;
              }
              if (morePaths.has(entry.path)) await openMore(drawerMenu);
              await drawerMenu.locator(`a[href="${entry.path}"]`).first().click();
              await expect(drawer).toBeHidden();
              await expectScreen(page, entry, problems, "gaveta", testInfo, meta, before);
            });
          }
          for (const path of shortcuts) {
            const entry = allowed.find((item) => item.path === path)!;
            await test.step(`barra de atalhos → ${entry.label}`, async () => {
              const before = await visibleH1Text(page, path);
              await bar.locator(`a[href="${path}"]`).first().click();
              await expectScreen(page, entry, problems, "atalhos", testInfo, meta, before);
            });
          }
        }
        if (external.length > 0) console.log(`[externo bloqueado] ${[...new Set(external)].join(", ")}`);
      });

      if (denied.length > 0) {
        test(`${persona} · ${branch}: rota sem permissão digitada à mão mostra "sem permissão"`, async ({ context, page }, testInfo) => {
          await preparePersonaSession(context, apiUrl, persona, branch);
          await routeRealContract(context, apiUrl, persona);
          await routeAccessDenials(context, apiUrl, persona);
          const problems = watch(page);
          for (const entry of denied) {
            await test.step(`${entry.path} digitada`, async () => {
              await openRoute(page, entry.path);
              expect(new URL(page.url()).pathname, `${entry.label}: continua no endereço digitado`).toBe(entry.path);
              await expect(page.getByText(FORBIDDEN_TITLE), `${entry.label}: mostra o estado "sem permissão"`).toBeVisible();
              await expect(page.getByRole("link", { name: "Voltar ao Início" })).toBeVisible();
              report(testInfo, { persona, branch, via: "digitada", id: entry.id, path: entry.path, forbidden: true, console: [...problems.console], serverErrors: [...problems.serverErrors] });
              expect(problems.console, `${entry.label}: nenhum erro no console`).toEqual([]);
              expect(problems.serverErrors, `${entry.label}: nenhuma resposta 5xx`).toEqual([]);
            });
          }
        });
      }
    }
  }
});
