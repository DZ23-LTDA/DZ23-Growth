import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * F1-B7 (pendência da I1) — o produto se chama DZ23, "gestão da sua empresa". O nome antigo
 * ("Growth Command Center") não aparece mais em lugar nenhum da interface: título da landing,
 * logotipo, texto alternativo da marca e marca branca padrão.
 */
const SRC = resolve(process.cwd(), "src");
const THIS_FILE = "config/nome-do-produto.test.ts";
const OLD_NAME = /Growth Command Center/iu;

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx|css|html)$/u.test(name)) out.push(full);
  }
  return out;
}

describe("nome do produto (F1-B7, pendência da I1)", () => {
  it("nenhum arquivo em src mostra o nome antigo", () => {
    const offenders = listSourceFiles(SRC)
      .filter((file) => relative(SRC, file).replaceAll("\\", "/") !== THIS_FILE)
      .filter((file) => OLD_NAME.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(offenders).toEqual([]);
  });

  it("a landing, o logotipo e a marca branca usam o subtítulo do DZ23", () => {
    const landing = readFileSync(join(SRC, "pages/LandingPage.tsx"), "utf8");
    const logo = readFileSync(join(SRC, "components/layout/AppLogo.tsx"), "utf8");
    const whiteLabel = readFileSync(join(SRC, "hooks/useWhiteLabel.ts"), "utf8");
    expect(landing).toContain('usePageTitle("DZ23 — Gestão da sua empresa")');
    expect(logo).toContain('"Gestão da sua empresa"');
    expect(whiteLabel).toContain('"Gestão da sua empresa"');
  });
});
