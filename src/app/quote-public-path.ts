/**
 * F2-G9 — caminho público do orçamento por link: `${APP_PUBLIC_URL}/orcamento/<token>`
 * (`QUOTE_PUBLIC_PATH = '/orcamento/'` em backend/api/src/sales/quote-share.service.ts).
 * Arquivo mínimo de propósito: o `main.tsx` importa daqui para escolher a raiz sem carregar o app.
 */
export const QUOTE_PUBLIC_PATH = "/orcamento/";

/** Token do caminho `/orcamento/<token>` (com ou sem barra final); `null` em qualquer outro caminho. */
export function quoteTokenFromPath(pathname: string): string | null {
  if (!pathname.startsWith(QUOTE_PUBLIC_PATH)) return null;
  const rest = pathname.slice(QUOTE_PUBLIC_PATH.length).replace(/\/$/u, "");
  if (!rest || rest.includes("/")) return null;
  return rest;
}
