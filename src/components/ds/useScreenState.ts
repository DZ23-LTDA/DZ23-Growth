/**
 * F1-B3 (A07, A21) — decide qual estado obrigatório a tela mostra a partir de uma consulta do
 * React Query. A tela renderiza `<ScreenState kind={...} />` para tudo que não for "ready".
 */
import { useSyncExternalStore } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ApiError } from "@/lib/http/ApiError";

export type ScreenKind = "loading" | "empty" | "error" | "forbidden" | "stale" | "offline" | "ready";

/** Dados mais velhos que isto aparecem como desatualizados (5 min). */
export const DEFAULT_STALE_AFTER_MS = 300_000;

export interface UseScreenStateOptions {
  isEmpty(data: unknown): boolean;
  staleAfterMs?: number;
}

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function readOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

/** 403 do servidor (ou código "forbidden"): falta de acesso, não falha. */
export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && (error.httpStatus === 403 || error.code === "forbidden");
}

export function useScreenState(query: UseQueryResult<unknown>, opts: UseScreenStateOptions): ScreenKind {
  const online = useSyncExternalStore(subscribeOnline, readOnline, () => true);
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const hasData = query.data !== undefined;

  if (query.isError && isForbidden(query.error)) return "forbidden";
  // Sem internet: sem nada para mostrar, a tela é "offline"; com dados em cache (mesmo recentes),
  // a tela continua útil mas SEMPRE aparece como desatualizada ("stale"), nunca como "ready" —
  // sem conexão não há como saber se o que está na tela ainda vale (F1-FIX1).
  if (!online) return hasData ? "stale" : "offline";
  if (query.isError) return hasData ? "stale" : "error";
  if (!hasData) return "loading";
  if (opts.isEmpty(query.data)) return "empty";
  if (query.dataUpdatedAt > 0 && Date.now() - query.dataUpdatedAt > staleAfterMs) return "stale";
  return "ready";
}

/**
 * Link de convite, aceite ou redefinição de senha com token inválido, expirado ou já usado (A21).
 * O servidor devolve o código no envelope de erro (`details.serverCode`).
 */
const EXPIRED_LINK_CODE = /(^|_)(TOKEN|INVITATION)_(INVALID|EXPIRED)$/;

export function isExpiredLinkError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const serverCode = error.details?.serverCode;
  return typeof serverCode === "string" && EXPIRED_LINK_CODE.test(serverCode);
}

export const EXPIRED_LINK_TITLE = "Este link não vale mais";
export const EXPIRED_LINK_ACTION = "Pedir um novo link";
