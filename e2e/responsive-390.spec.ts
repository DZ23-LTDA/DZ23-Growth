import { expect, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "./helpers/jornada";
import { mainRoutes } from "./helpers/main-routes";
import { openRoute, type OwnerBranch } from "./helpers/owner-session";
import { routeSampleData } from "./helpers/sample-data";
import { preparePersonaSession, type Persona } from "./helpers/seller-session";

/**
 * F1-I3 — 390 px sem rolagem horizontal em todas as rotas principais.
 *
 * Viewport 390×844 (forçado pelo `playwright.responsive.config.ts` nos projetos `mobile-chromium`
 * e `chromium`). Para cada rota de `mainRoutes()`, nos ramos comércio e serviços, como dono e como
 * vendedor (perfil pronto "Vendedor"):
 *   - `document.documentElement.scrollWidth <= 390`;
 *   - nenhum elemento visível com `getBoundingClientRect().right > 390` (o que um contêiner com
 *     rolagem própria ou `overflow` recortado esconde não é visível e não conta);
 *   - alvos de toque do `MobileNav` (barra "Atalhos") com pelo menos 44×44 px.
 *
 * As telas com tabela recebem registros de exemplo com texto longo (`helpers/sample-data.ts`):
 * lista vazia não mede tabela nenhuma.
 *
 * Relatório opcional em JSONL (`E2E_RESPONSIVE_REPORT`) para a evidência.
 */

const enabled = process.env.E2E_RESPONSIVE === "1";
const apiUrl = process.env.E2E_RESPONSIVE_API_URL ?? "";
const reportFile = process.env.E2E_RESPONSIVE_REPORT;
/** Pasta opcional para capturas de tela (evidência). */
const shotsDir = process.env.E2E_RESPONSIVE_SHOTS;
const WIDTH = 390;
const MIN_TARGET = 44;
const BRANCHES: readonly OwnerBranch[] = ["comercio", "servicos"];
// F6-J1: o financeiro entra (abre Relatórios). F5-J1: operador de caixa, técnico e estoquista entram (o menu e as telas da F5 mudam com o perfil).
const PERSONAS: readonly Persona[] = ["dono", "vendedor", "operador_caixa", "tecnico", "estoquista", "financeiro"];

interface Overflow {
  selector: string;
  right: number;
  text: string;
}

interface Measure {
  viewport: number;
  scrollWidth: number;
  overflowing: Overflow[];
  smallTargets: { text: string; width: number; height: number }[];
  mobileNavTargets: number;
  /** Contêineres que pedem rolagem lateral (conteúdo mais largo que a caixa): o mesmo que rolar a página. */
  sideScrollers: Overflow[];
}

/** Mede a tela no navegador (código autocontido: roda dentro da página). */
async function measure(page: Page, minTarget: number): Promise<Measure> {
  return page.evaluate((min) => {
    const doc = document.documentElement;

    const describe = (element: Element) => {
      const id = element.id ? `#${element.id}` : "";
      const testId = element.getAttribute("data-testid");
      const classes = typeof element.className === "string" ? element.className.split(/\s+/u).filter(Boolean).slice(0, 3) : [];
      return `${element.tagName.toLowerCase()}${id}${testId ? `[data-testid="${testId}"]` : ""}${classes.length ? `.${classes.join(".")}` : ""}`;
    };

    /** Parte da caixa que aparece: recortada por todo ancestral com `overflow` diferente de `visible`. */
    const visibleRight = (element: Element): number | null => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return null;
      const style = getComputedStyle(element);
      if (style.visibility === "hidden" || style.display === "contents") return null;
      let left = box.left;
      let right = box.right;
      let node: Element = element;
      while (node.parentElement && node.parentElement !== document.body && node.parentElement !== doc) {
        // `position: fixed` sai do recorte dos ancestrais (caso comum, sem transform no caminho).
        if (getComputedStyle(node).position === "fixed") break;
        const parent: Element = node.parentElement;
        if (getComputedStyle(parent).overflowX !== "visible") {
          const clip = parent.getBoundingClientRect();
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.right);
          if (right <= left) return null;
        }
        node = parent;
      }
      return right;
    };

    const overflowing: { selector: string; right: number; text: string }[] = [];
    for (const element of document.querySelectorAll("body *")) {
      const right = visibleRight(element);
      if (right === null || right <= doc.clientWidth + 0.5) continue;
      // Só o mais externo interessa: filho de quem já transborda herda o estouro.
      if (overflowing.some((item) => (item as unknown as { node: Element }).node?.contains(element))) continue;
      const entry = {
        selector: describe(element),
        right: Math.round(right * 10) / 10,
        text: (element.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 60),
      };
      Object.defineProperty(entry, "node", { value: element, enumerable: false });
      overflowing.push(entry);
      if (overflowing.length >= 8) break;
    }

    const nav = document.querySelector('nav[aria-label="Atalhos"]');
    const targets = nav ? Array.from(nav.querySelectorAll("a[href], button")) : [];
    const smallTargets = targets
      .map((target) => {
        const box = target.getBoundingClientRect();
        return { text: (target.textContent ?? "").trim().slice(0, 30), width: Math.round(box.width), height: Math.round(box.height) };
      })
      .filter((target) => target.width < min || target.height < min);

    const sideScrollers: { selector: string; right: number; text: string }[] = [];
    for (const element of document.querySelectorAll("body *")) {
      const style = getComputedStyle(element);
      if (style.overflowX !== "auto" && style.overflowX !== "scroll") continue;
      if (element.clientWidth === 0 || element.scrollWidth <= element.clientWidth + 1) continue;
      sideScrollers.push({
        selector: describe(element),
        right: element.scrollWidth - element.clientWidth,
        text: (element.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 60),
      });
      if (sideScrollers.length >= 8) break;
    }

    return {
      sideScrollers,
      viewport: window.innerWidth,
      scrollWidth: doc.scrollWidth,
      overflowing: overflowing.map(({ selector, right, text }) => ({ selector, right, text })),
      smallTargets,
      mobileNavTargets: targets.length,
    };
  }, minTarget);
}

test.describe("F1-I3 390 px sem rolagem horizontal nas rotas principais", () => {
  test.skip(!enabled || !apiUrl, "Rode com: npx playwright test -c playwright.responsive.config.ts");

  for (const persona of PERSONAS) {
    for (const branch of BRANCHES) {
      for (const route of mainRoutes()) {
        test(`${persona} · ${branch} · ${route.label} (${route.url}) cabe em 390 px`, async ({ context, page }, testInfo) => {
          const external = await preparePersonaSession(context, apiUrl, persona, branch);
          await routeSampleData(context, apiUrl);
          await openRoute(page, route.url);
          expect(new URL(page.url()).pathname, "a rota não pode cair em login nem em outra tela").toBe(route.path);
          const crash = await page.locator("details pre").first().textContent({ timeout: 500 }).catch(() => null);
          expect(crash, `a tela ${route.url} quebrou`).toBeNull();

          const result = await measure(page, MIN_TARGET);
          if (shotsDir) {
            const name = `${testInfo.project.name}-${persona}-${branch}-${route.id}.png`;
            await page.screenshot({ path: `${shotsDir}/${name}`, fullPage: true });
          }

          if (reportFile) {
            mkdirSync(dirname(reportFile), { recursive: true });
            appendFileSync(
              reportFile,
              `${JSON.stringify({ project: testInfo.project.name, persona, branch, path: route.url, ...result, blockedExternal: [...new Set(external)] })}\n`,
            );
          }

          expect(result.viewport, "o viewport é o de 390 px").toBe(WIDTH);
          expect(result.scrollWidth, `documento mais largo que a tela em ${route.url}`).toBeLessThanOrEqual(WIDTH);
          expect(result.overflowing, `elementos visíveis passando de ${WIDTH} px em ${route.url}`).toEqual([]);
          expect(result.sideScrollers, `conteúdo que só aparece rolando para o lado em ${route.url}`).toEqual([]);
          if (route.path.startsWith("/dashboard")) {
            expect(result.mobileNavTargets, "a barra de atalhos aparece em 390 px").toBeGreaterThan(0);
          }
          expect(result.smallTargets, `alvos de toque da barra de atalhos abaixo de ${MIN_TARGET}×${MIN_TARGET} px`).toEqual([]);
          if (external.length > 0) console.log(`[externo bloqueado] ${route.url}: ${[...new Set(external)].join(", ")}`);
        });
      }
    }
  }
});

/**
 * Telas que só aparecem depois de um clique (formulário largo dentro de uma rota). Cada uma abre a
 * partir da rota, com os dados de exemplo, e passa pela mesma medição.
 */
const OPENED_SCREENS: readonly { name: string; path: string; open: (page: Page) => Promise<void> }[] = [
  {
    name: "editor do perfil Vendedor (matriz de permissões)",
    path: "/dashboard/configuracoes/usuarios-e-perfis",
    open: async (page) => {
      await page.getByRole("button", { name: "Abrir Vendedor" }).click();
      await page.getByText("O que o perfil pode fazer em cada área").waitFor({ state: "attached" });
    },
  },
  {
    name: "editor de novo perfil",
    path: "/dashboard/configuracoes/usuarios-e-perfis",
    open: async (page) => {
      await page.getByRole("button", { name: "Novo perfil" }).click();
      await page.getByText("O que o perfil pode fazer em cada área").waitFor({ state: "attached" });
    },
  },
];

test.describe("F1-I3 390 px nas telas abertas por clique", () => {
  test.skip(!enabled || !apiUrl, "Rode com: npx playwright test -c playwright.responsive.config.ts");

  for (const screen of OPENED_SCREENS) {
    test(`dono · comercio · ${screen.name} cabe em 390 px`, async ({ context, page }, testInfo) => {
      await preparePersonaSession(context, apiUrl, "dono", "comercio");
      await routeSampleData(context, apiUrl);
      await openRoute(page, screen.path);
      await screen.open(page);
      const result = await measure(page, MIN_TARGET);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/${testInfo.project.name}-aberta-${screen.name.replace(/\W+/gu, "-")}.png`, fullPage: true });
      if (reportFile) {
        mkdirSync(dirname(reportFile), { recursive: true });
        appendFileSync(reportFile, `${JSON.stringify({ project: testInfo.project.name, persona: "dono", branch: "comercio", path: screen.path, opened: screen.name, ...result })}\n`);
      }
      expect(result.scrollWidth, `documento mais largo que a tela (${screen.name})`).toBeLessThanOrEqual(WIDTH);
      expect(result.overflowing, `elementos visíveis passando de ${WIDTH} px (${screen.name})`).toEqual([]);
      expect(result.sideScrollers, `conteúdo que só aparece rolando para o lado (${screen.name})`).toEqual([]);
    });
  }
});
