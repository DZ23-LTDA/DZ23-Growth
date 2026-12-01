import { TOKENS } from "./tokens";

/**
 * Cor da marca da empresa aplicada como `--primary` sem quebrar o AA (F1-I2, WCAG 1.4.3).
 *
 * A cor escolhida em Configurações (ou o verde-azulado padrão do `settingsStore`) vira fundo de
 * botão e também texto de link sobre o fundo da página. Uma cor só precisa passar nas duas: texto
 * do botão ≥ 4,5:1 sobre ela e ela ≥ 4,5:1 sobre as superfícies do tema. Quando a cor pedida não
 * passa, ela é clareada (tema escuro) ou escurecida (tema claro) o mínimo necessário, mantendo o
 * tom; o texto do botão é o do tema ou, se não der, o do tema oposto.
 */
export type ThemeName = "light" | "dark";

/** Fundos onde a primária aparece como texto: página e cartão de cada tema. */
const SURFACES: Record<ThemeName, readonly string[]> = {
  light: [TOKENS.light.background, "#ffffff"],
  dark: [TOKENS.dark.background, "#151b23"],
};

const MIN_TEXT_CONTRAST = 4.5;

type Rgb = [number, number, number];

function parseHex(value: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/iu.exec(value.trim());
  if (!match) return null;
  const hex = match[1].length === 3 ? [...match[1]].map((c) => c + c).join("") : match[1];
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
}

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contraste WCAG 2.x entre duas cores `#rgb`/`#rrggbb`. */
export function contrastRatio(a: string, b: string): number {
  const ra = parseHex(a);
  const rb = parseHex(b);
  if (!ra || !rb) return 1;
  const [hi, lo] = [luminance(ra), luminance(rb)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return [0, 1, 2].map((i) => from[i] + (to[i] - from[i]) * amount) as Rgb;
}

export function accessibleBrandColors(brand: string, theme: ThemeName): { primary: string; primaryForeground: string } {
  const tokens = TOKENS[theme];
  const other = TOKENS[theme === "dark" ? "light" : "dark"];
  const foregrounds = [tokens["primary-foreground"], other["primary-foreground"]];
  const parsed = parseHex(brand);
  if (!parsed) return { primary: tokens.primary, primaryForeground: tokens["primary-foreground"] };

  const target: Rgb = theme === "dark" ? [255, 255, 255] : [0, 0, 0];
  for (let step = 0; step <= 50; step += 1) {
    const candidate = toHex(mix(parsed, target, step / 50));
    const readableAsText = SURFACES[theme].every((surface) => contrastRatio(candidate, surface) >= MIN_TEXT_CONTRAST);
    const foreground = foregrounds.find((fg) => contrastRatio(fg, candidate) >= MIN_TEXT_CONTRAST);
    if (readableAsText && foreground) return { primary: candidate, primaryForeground: foreground };
  }
  return { primary: tokens.primary, primaryForeground: tokens["primary-foreground"] };
}
