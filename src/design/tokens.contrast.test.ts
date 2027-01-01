import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { TOKENS, TOKEN_NAMES, type TokenName } from "./tokens";

// F1-B1: contraste WCAG 2.x calculado aqui mesmo, sem depender do código que está sendo testado.
function canalLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminancia(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`cor fora do formato #rrggbb: ${hex}`);
  const n = m[1];
  const [r, g, b] = [0, 2, 4].map((i) => canalLinear(parseInt(n.slice(i, i + 2), 16) / 255));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const a = luminancia(hexA);
  const b = luminancia(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const TEMAS = ["light", "dark"] as const;
const PARES_TEXTO: Array<[TokenName, TokenName]> = [
  ["foreground", "background"],
  ["muted-foreground", "background"],
  ["muted-foreground", "muted"],
  ["primary-foreground", "primary"],
  ["primary-foreground", "primary-hover"],
  ["success-foreground", "success"],
  ["warning-foreground", "warning"],
  ["danger-foreground", "danger"],
  ["info-foreground", "info"],
];
// Cor de estado também aparece como texto direto sobre o fundo (ex.: "text-destructive").
const ESTADOS_COMO_TEXTO: TokenName[] = ["primary", "success", "warning", "danger", "info"];
const PARES_NAO_TEXTO: Array<[TokenName, TokenName]> = [
  ["border", "background"],
  ["focus", "background"],
  ["ring", "background"],
];

describe("tokens de cor — contraste AA (F1-B1)", () => {
  it("define todos os nomes nos dois temas, em #rrggbb", () => {
    for (const tema of TEMAS) {
      for (const nome of TOKEN_NAMES) {
        expect(TOKENS[tema][nome], `${tema}.${nome}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  for (const tema of TEMAS) {
    it.each(PARES_TEXTO)(`${tema}: %s sobre %s tem pelo menos 4,5:1`, (frente, fundo) => {
      expect(contrastRatio(TOKENS[tema][frente], TOKENS[tema][fundo])).toBeGreaterThanOrEqual(4.5);
    });

    it.each(ESTADOS_COMO_TEXTO)(`${tema}: %s como texto sobre background tem pelo menos 4,5:1`, (nome) => {
      expect(contrastRatio(TOKENS[tema][nome], TOKENS[tema].background)).toBeGreaterThanOrEqual(4.5);
    });

    it.each(PARES_NAO_TEXTO)(`${tema}: %s sobre %s tem pelo menos 3:1`, (frente, fundo) => {
      expect(contrastRatio(TOKENS[tema][frente], TOKENS[tema][fundo])).toBeGreaterThanOrEqual(3);
    });
  }
});

// theme.css não importa TypeScript: ele repete os valores. Este teste garante que os dois não se
// separam (mesmo nome de variável, mesmo valor).
function blocoCss(css: string, seletor: string): Record<string, string> {
  const inicio = css.indexOf(`${seletor} {`);
  if (inicio < 0) return {};
  const fim = css.indexOf("\n}", inicio);
  const corpo = css.slice(inicio, fim);
  const vars: Record<string, string> = {};
  for (const m of corpo.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)) vars[m[1]] = m[2].trim();
  return vars;
}

describe("theme.css espelha tokens.ts (F1-B1)", () => {
  const css = readFileSync(resolve(process.cwd(), "src/theme.css"), "utf8");
  const blocos = { light: blocoCss(css, ":root"), dark: blocoCss(css, ".dark") };

  for (const tema of TEMAS) {
    it(`${tema}: cada token vira --<nome> com o mesmo valor`, () => {
      for (const nome of TOKEN_NAMES) {
        expect(blocos[tema][nome]?.toLowerCase(), `${tema} --${nome}`).toBe(TOKENS[tema][nome].toLowerCase());
      }
    });
  }

  it("mantém os nomes antigos como apelidos (nenhum componente perde a cor)", () => {
    const raiz = blocos.light;
    expect(raiz.destructive).toBe("var(--danger)");
    expect(raiz["destructive-foreground"]).toBe("var(--danger-foreground)");
    expect(raiz.input).toBe("var(--border)");
    for (const nome of ["card", "popover", "secondary", "accent", "sidebar", "chart-1"]) {
      expect(raiz[nome], `--${nome}`).toBeTruthy();
    }
  });

  it("foco visível de 2 px com afastamento de 2 px usando --focus", () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\);[^}]*outline-offset:\s*2px;/);
  });
});
