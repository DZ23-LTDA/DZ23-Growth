/**
 * F1-B1 — tokens do design system do DZ23.
 *
 * Fonte única dos valores de cor, tipo, espaço, raio e foco. `src/theme.css` repete as cores como
 * variáveis CSS com os MESMOS nomes (`--background`, `--success`...) porque CSS não importa
 * TypeScript; `tokens.contrast.test.ts` garante que os dois não se separam e que todo par de uso
 * passa no contraste AA (texto ≥ 4,5:1; borda e foco ≥ 3:1) nos dois temas.
 *
 * Tema claro: os valores que já passavam foram mantidos (só convertidos de oklch para hex). Mudou
 * apenas o que o AA exigia: `border` (1,21:1 → 3,08:1) e as cores de estado, que não existiam.
 */
export const TOKEN_NAMES = [
  "background",
  "foreground",
  "muted",
  "muted-foreground",
  "primary",
  "primary-foreground",
  "primary-hover",
  "success",
  "success-foreground",
  "warning",
  "warning-foreground",
  "danger",
  "danger-foreground",
  "info",
  "info-foreground",
  "border",
  "ring",
  "focus",
] as const;

export type TokenName = (typeof TOKEN_NAMES)[number];

export type ThemeTokens = Record<TokenName, string>;

const light: ThemeTokens = {
  background: "#f9fafb", // oklch(0.985 0.002 250)
  foreground: "#121921", // oklch(0.21 0.02 255)
  muted: "#f1f4f6", // oklch(0.965 0.004 250)
  "muted-foreground": "#636a72", // oklch(0.52 0.015 255)
  primary: "#2863ab", // oklch(0.5 0.13 255)
  "primary-foreground": "#fcfcfc", // oklch(0.99 0 0)
  "primary-hover": "#1f4f8a", // afasta do texto do botão: o contraste sobe com o cursor em cima
  success: "#15803d", // mesmo verde de --color-bolten-green
  "success-foreground": "#fcfcfc",
  warning: "#b45309",
  "warning-foreground": "#fcfcfc",
  danger: "#c21725", // oklch(0.52 0.2 25), o antigo --destructive
  "danger-foreground": "#fcfcfc",
  info: "#0369a1",
  "info-foreground": "#fcfcfc",
  border: "#8b9095", // era #e2e5e8 (1,21:1); o tom antigo segue em --border-subtle (decorativo)
  ring: "#2863ab",
  focus: "#2863ab",
};

const dark: ThemeTokens = {
  background: "#0f141b",
  foreground: "#e8ecf1",
  muted: "#1c232d",
  "muted-foreground": "#9aa4b1",
  primary: "#6ea8f5",
  "primary-foreground": "#0b1220",
  "primary-hover": "#8abaf8",
  success: "#4ade80",
  "success-foreground": "#05240f",
  warning: "#fbbf24",
  "warning-foreground": "#2a1a00",
  danger: "#f87171",
  "danger-foreground": "#2b0707",
  info: "#38bdf8",
  "info-foreground": "#062233",
  border: "#5d6878",
  ring: "#6ea8f5",
  focus: "#6ea8f5",
};

export const TOKENS: { light: ThemeTokens; dark: ThemeTokens } = { light, dark };

/** Escala de tipo: tamanho / altura de linha em px (igual à escala padrão do Tailwind 4). */
export const TYPE_SCALE = {
  "text-xs": { size: 12, lineHeight: 16 },
  "text-sm": { size: 14, lineHeight: 20 },
  "text-base": { size: 16, lineHeight: 24 },
  "text-lg": { size: 18, lineHeight: 28 },
  "text-xl": { size: 20, lineHeight: 28 },
  "text-2xl": { size: 24, lineHeight: 32 },
} as const;

/** Espaçamento base: todo espaço é múltiplo de 4 px. */
export const SPACING_BASE_PX = 4;

/** Raio padrão: 8 px (`--radius: 0.5rem` na base de 16 px). */
export const RADIUS_PX = 8;

/** Foco visível aplicado em `:focus-visible` por `theme.css`. */
export const FOCUS_RING = { width: 2, offset: 2, color: "var(--focus)" } as const;
