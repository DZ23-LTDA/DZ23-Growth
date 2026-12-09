/**
 * F3-I4 — caminho público da cobrança por link: `${APP_PUBLIC_URL}/cobranca/<token>`
 * (`chargePublicUrl` em backend/api/src/payments/charges/public-charge.ts). Arquivo mínimo de propósito:
 * o `main.tsx` importa daqui para escolher a raiz sem carregar o app (mesmo desenho do orçamento por link).
 */
export const CHARGE_PUBLIC_PATH = "/cobranca/";

/** Token do caminho `/cobranca/<token>` (com ou sem barra final); `null` em qualquer outro caminho. */
export function chargeTokenFromPath(pathname: string): string | null {
  if (!pathname.startsWith(CHARGE_PUBLIC_PATH)) return null;
  const rest = pathname.slice(CHARGE_PUBLIC_PATH.length).replace(/\/$/u, "");
  if (!rest || rest.includes("/")) return null;
  return rest;
}
