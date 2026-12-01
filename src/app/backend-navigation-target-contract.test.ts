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
  for (const match of ROUTER.matchAll(/"(\/?dashboard\/[a-zA-Z0-9/:_-]*)"/g)) {
    found.add(match[1].startsWith("/") ? match[1] : `/${match[1]}`);
  }
  return found;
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
        for (const match of text.matchAll(/['"`](\/dashboard\/[a-zA-Z0-9/_-]*)['"`]/g)) {
          out.push({ href: match[1], file: path.slice(BACKEND_SRC.length + 1) });
        }
      }
    }
  };
  walk(BACKEND_SRC);
  return out;
}

describe("addresses the API sends to the browser", () => {
  it("finds destinations to check, so a silent extraction failure cannot pass", () => {
    expect(emittedTargets().length).toBeGreaterThan(5);
    expect(declaredRoutes().size).toBeGreaterThan(20);
  });

  it("only points at screens that exist", () => {
    const routes = declaredRoutes();
    const broken = emittedTargets()
      .filter(({ href }) => !routes.has(href))
      .map(({ href, file }) => `${href} (emitido por ${file})`);

    // A dead href is worse than no href: the click looks like the product froze.
    expect([...new Set(broken)]).toEqual([]);
  });
});
