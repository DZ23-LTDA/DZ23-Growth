import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { test } from "./helpers/jornada";
import { opcoesDeContextoDaBarreira } from "./helpers/alvo-explicito";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { mainRoutes } from "./helpers/main-routes";
import { openRoute, prepareOwnerSession, type OwnerBranch, type PageTheme } from "./helpers/owner-session";

/**
 * F1-I2 — rotas principais sem violação AA, pelo axe.
 *
 * Para cada rota de `mainRoutes()`, logado como dono da empresa A, nos ramos comércio e serviços:
 * `AxeBuilder` com `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa` → zero violações `serious` e
 * `critical`. As `moderate`/`minor` não reprovam; vão para o relatório (`E2E_A11Y_REPORT`, JSONL).
 *
 * Temas: "escuro" é o app como o `index.html` o entrega (`<html class="dark">`, para todo mundo);
 * "claro" tira a classe antes de o app rodar e confere os tokens do tema claro (ver owner-session).
 *
 * Roda só pelo `playwright.a11y.config.ts` (build local + API simulada).
 */

const enabled = process.env.E2E_A11Y === "1";
const apiUrl = process.env.E2E_A11Y_API_URL ?? "";
const reportFile = process.env.E2E_A11Y_REPORT;
// F5-J1: o ramo misto (comércio e serviços) entra: é o único em que Caixa, Estoque, Compras, Agenda e Ordens de serviço estão juntos no menu principal.
const BRANCHES: readonly OwnerBranch[] = ["comercio", "servicos", "misto"];
const THEMES: readonly PageTheme[] = ["escuro", "claro"];
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

test.describe("F1-I2 acessibilidade AA (axe) nas rotas principais", () => {
  test.skip(!enabled || !apiUrl, "Rode com: npx playwright test -c playwright.a11y.config.ts");

  for (const theme of THEMES) {
  for (const branch of BRANCHES) {
    for (const route of mainRoutes()) {
      test(`${theme} · ${branch} · ${route.label} (${route.url}) sem violação serious/critical`, async ({ browser }, testInfo) => {
        const context = await browser.newContext({ ...opcoesDeContextoDaBarreira(), serviceWorkers: "block" });
        const external = await prepareOwnerSession(context, apiUrl, branch, theme);
        const page = await context.newPage();
        // F3-J1: a página pública da cobrança segue o tema do aparelho (não o do app): o tema pedido vira a preferência do sistema.
        if (route.path.startsWith("/cobranca/")) await page.emulateMedia({ colorScheme: theme === "escuro" ? "dark" : "light" });
        await openRoute(page, route.url);
        expect(new URL(page.url()).pathname, "a rota não pode cair em login nem em outra tela").toBe(route.path);
        // Tela quebrada (fronteira de erro com "Detalhes técnicos") não conta como tela auditada.
        const crash = await page.locator("details pre").first().textContent({ timeout: 500 }).catch(() => null);
        expect(crash, `a tela ${route.url} quebrou`).toBeNull();

        const result = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
        const blocking = result.violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
        const others = result.violations.filter((violation) => violation.impact !== "serious" && violation.impact !== "critical");

        if (reportFile) {
          mkdirSync(dirname(reportFile), { recursive: true });
          const line = {
            project: testInfo.project.name,
            theme,
            branch,
            url: route.url,
            blockedExternal: [...new Set(external)],
            violations: result.violations.map((violation) => ({
              id: violation.id,
              impact: violation.impact,
              help: violation.help,
              nodes: violation.nodes.map((node) => node.target.join(" ")).slice(0, 10),
              detail: violation.nodes.slice(0, 3).map((node) => ({ html: node.html.slice(0, 200), summary: node.failureSummary ?? "" })),
            })),
          };
          appendFileSync(reportFile, `${JSON.stringify(line)}\n`);
        }

        const summary = blocking.map((violation) =>
          `${violation.impact} ${violation.id}: ${violation.help}\n    ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 5).join("\n    ")}`,
        );
        const temaAplicado = await page.evaluate(() => document.documentElement.classList.contains("dark"));
        expect(temaAplicado, "o tema pedido é o que a página mostra").toBe(theme === "escuro");
        if (others.length > 0) console.log(`[moderate/minor] ${theme} ${branch} ${route.url}: ${others.map((v) => `${v.id}(${v.nodes.length})`).join(", ")}`);
        expect(summary, `violações serious/critical em ${route.url}`).toEqual([]);
        // A barreira corta todo host externo; quem tentou sair fica no relatório (não é falha de AA).
        if (external.length > 0) console.log(`[externo bloqueado] ${route.url}: ${[...new Set(external)].join(", ")}`);
        await context.close();
      });
    }
  }
  }
});
