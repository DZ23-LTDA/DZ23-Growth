import { describe, expect, it } from "vitest";

import { accessibleBrandColors, contrastRatio } from "./brand-color";
import { TOKENS } from "./tokens";

// Superfícies onde a cor da marca aparece como texto (links, botões "ghost") e como fundo.
const SUPERFICIES = { light: ["#f9fafb", "#ffffff"], dark: ["#0f141b", "#151b23"] } as const;

describe("accessibleBrandColors (F1-I2)", () => {
  it("calcula o contraste WCAG", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#0b1220", "#0f766e")).toBeCloseTo(3.42, 1);
  });

  for (const theme of ["light", "dark"] as const) {
    for (const brand of ["#0f766e", "#2863ab", "#ff5a1f", "#ffeb3b", "#111111", "#6ea8f5", "#000000", "#ffffff"]) {
      it(`${theme}: a cor ${brand} vira primária com texto legível e legível como texto`, () => {
        const { primary, primaryForeground, primaryHover } = accessibleBrandColors(brand, theme);
        expect(contrastRatio(primaryForeground, primary)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(primaryForeground, primaryHover), "com o cursor em cima").toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(primary, primaryHover), "o cursor em cima se percebe").toBeGreaterThan(1.05);
        for (const surface of SUPERFICIES[theme]) {
          expect(contrastRatio(primary, surface)).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }

  it("não mexe numa cor que já passa (o azul padrão do tema claro)", () => {
    expect(accessibleBrandColors(TOKENS.light.primary, "light")).toEqual({
      primary: TOKENS.light.primary,
      primaryForeground: TOKENS.light["primary-foreground"],
      primaryHover: expect.stringMatching(/^#[0-9a-f]{6}$/u),
    });
  });

  it("o verde-azulado padrão no tema escuro clareia e usa texto escuro", () => {
    const { primary, primaryForeground } = accessibleBrandColors("#0f766e", "dark");
    expect(primary).not.toBe("#0f766e");
    expect(primaryForeground).toBe(TOKENS.dark["primary-foreground"]);
  });

  it("cor inválida cai na primária do tema", () => {
    expect(accessibleBrandColors("azul", "dark").primary).toBe(TOKENS.dark.primary);
  });
});
