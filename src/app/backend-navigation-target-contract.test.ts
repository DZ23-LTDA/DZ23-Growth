import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The API hands the browser ready-made destinations: every "Jornada comercial"
 * card, every attention item and every action the Sofia is allowed to suggest
 * carries an href minted in backend/api/src. Nothing used to check that those
 * addresses correspond to a screen that exists.
 *
 * They did not. `/dashboard/clientes` and `/dashboard/pipeline` were emitted for
 * four of the six journey stages; neither route is declared, so the catch-all
 * bounced the click back to the panel with no error. The user saw the screen
 * flicker and nothing happen.
 *
 * A typo is a one-line fix. The absence of this check is why nobody noticed.
 *
 * F4-H1: os endereços montados com template literal (`/dashboard/produtos/${id}`) e os que levam parâmetro de busca
 * (`/dashboard/vendas?documento=...`) também passam pela conferência: cada `${...}` vira um segmento dinâmico (`:param`),
 * que só casa com um segmento dinâmico declarado (`:id`) ou com o curinga (`*`); a busca e o `#` não contam.
 */

// F1-A1: as rotas do app de empresa nascem do registro único de módulos, então os
// caminhos canônicos delas são lidos de lá junto com o router.
const ROUTER = [
  readFileSync(resolve(process.cwd(), "src/app/router.tsx"), "utf8"),
  readFileSync(resolve(process.cwd(), "src/app/modules/registry.ts"), "utf8"),
].join("\n");
const BACKEND_SRC = resolve(process.cwd(), "backend/api/src");

/** Every dashboard address the router can resolve, redirect targets included. */
function declaredRoutes(): Set<string> {
  const found = new Set<string>();
  for (const match of ROUTER.matchAll(/"(\/?dashboard\/[a-zA-Z0-9/:_*-]*)"/g)) {
    found.add(match[1].startsWith("/") ? match[1] : `/${match[1]}`);
  }
  return found;
}

/** O caminho do endereço emitido, sem busca nem `#`, com cada `${...}` como `:param`. */
function normalizeEmittedTarget(href: string): string {
  const withoutQuery = href.replace(/[?#].*$/u, "");
  const segments = withoutQuery.split("/").map((segment) => (segment.includes("${") ? ":param" : segment));
  const path = segments.join("/");
  return path.length > 1 ? path.replace(/\/+$/u, "") : path;
}

/** O caminho normalizado abre alguma rota declarada? `:x` declarado aceita só segmento dinâmico; `*` aceita o resto. */
function resolvesToDeclaredRoute(path: string, routes: ReadonlySet<string>): boolean {
  if (routes.has(path)) return true;
  const wanted = path.split("/");
  return [...routes].some((route) => {
    const declared = route.split("/");
    for (let index = 0; index < declared.length; index += 1) {
      const segment = declared[index]!;
      if (segment === "*") return index < wanted.length;
      const actual = wanted[index];
      if (actual === undefined) return false;
      if (segment.startsWith(":")) continue;
      if (actual.startsWith(":") || actual !== segment) return false;
    }
    return declared.length === wanted.length;
  });
}

let emittedTargetsCache: Array<{ href: string; file: string }> | undefined;

/**
 * Every dashboard address the API mints, with the file that mints it.
 * Varre ~900 arquivos do backend de forma síncrona: faz isso uma vez só por
 * arquivo de teste, para não estourar o tempo limite com a suíte em paralelo.
 */
function emittedTargets(): Array<{ href: string; file: string }> {
  emittedTargetsCache ??= scanEmittedTargets();
  return emittedTargetsCache;
}

function scanEmittedTargets(): Array<{ href: string; file: string }> {
  const out: Array<{ href: string; file: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const text = readFileSync(path, "utf8");
        // Texto entre aspas simples/duplas, ou template literal (com `${...}`), que começa por /dashboard/.
        for (const match of text.matchAll(/(['"])(\/dashboard\/[^'"\s]*)\1|`(\/dashboard\/(?:[^`$]|\$\{[^}]*\})*)`/g)) {
          out.push({ href: match[2] ?? match[3]!, file: path.slice(BACKEND_SRC.length + 1) });
        }
      }
    }
  };
  walk(BACKEND_SRC);
  return out;
}

describe("normalização dos endereços montados com template literal (F4-H1)", () => {
  const routes = new Set(["/dashboard/produtos", "/dashboard/configuracoes/integracoes/:provider", "/dashboard/administracao/*"]);

  it("troca cada ${...} por :param e tira busca, # e a barra final", () => {
    expect(normalizeEmittedTarget("/dashboard/produtos/${id}")).toBe("/dashboard/produtos/:param");
    expect(normalizeEmittedTarget("/dashboard/vendas?documento=${id}")).toBe("/dashboard/vendas");
    expect(normalizeEmittedTarget("/dashboard/relatorios/#resumo")).toBe("/dashboard/relatorios");
  });

  it("segmento dinâmico emitido só abre rota com segmento dinâmico ou curinga", () => {
    expect(resolvesToDeclaredRoute("/dashboard/produtos/:param", routes)).toBe(false);
    expect(resolvesToDeclaredRoute("/dashboard/configuracoes/integracoes/:param", routes)).toBe(true);
    expect(resolvesToDeclaredRoute("/dashboard/configuracoes/integracoes/asaas", routes)).toBe(true);
    expect(resolvesToDeclaredRoute("/dashboard/administracao/:param/detalhe", routes)).toBe(true);
    expect(resolvesToDeclaredRoute("/dashboard/produtos", routes)).toBe(true);
  });
});

describe("addresses the API sends to the browser", () => {
  it("finds destinations to check, so a silent extraction failure cannot pass", () => {
    expect(emittedTargets().length).toBeGreaterThan(5);
    expect(declaredRoutes().size).toBeGreaterThan(20);
  });

  it("only points at screens that exist", () => {
    const routes = declaredRoutes();
    const broken = emittedTargets()
      .filter(({ href }) => !resolvesToDeclaredRoute(normalizeEmittedTarget(href), routes))
      .map(({ href, file }) => `${href} (emitido por ${file})`);

    // A dead href is worse than no href: the click looks like the product froze.
    expect([...new Set(broken)]).toEqual([]);
  });
});
