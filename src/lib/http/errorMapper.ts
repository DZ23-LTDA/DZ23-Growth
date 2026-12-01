/**
 * Translate ApiError -> user feedback (toast + optional global state).
 *
 * Usage:
 *   import { toastFromApiError } from "@/lib/http/errorMapper";
 *   catch (err) { toastFromApiError(err); }
 *
 * Mount `<GlobalApiErrorBridge />` once (AppShell) to hook toasts and
 * navigation to the shared 401/5xx boundaries (403 never covers the screen).
 */

import { toast } from "sonner";
import { ApiError, type ApiErrorCode } from "@/lib/http/ApiError";

const DEFAULT_MESSAGES: Record<ApiErrorCode, string> = {
  network: "Não foi possível completar a requisição à API.",
  timeout: "A requisição demorou demais e foi cancelada.",
  canceled: "Requisição cancelada.",
  unauthorized: "Sessão expirada. Faça login novamente.",
  forbidden: "Você não tem permissão para esta ação.",
  not_found: "Recurso não encontrado.",
  conflict: "Conflito com o estado atual dos dados.",
  validation: "Verifique os campos e tente novamente.",
  rate_limited: "Muitas requisições. Aguarde alguns segundos.",
  server: "Erro no servidor. Tente novamente.",
  parse: "Resposta inválida do servidor.",
  unknown: "Ocorreu um erro inesperado.",
};

function shouldUseSemanticDefault(e: ApiError): boolean {
  if (e.code === "rate_limited") return true;
  return /^Falha na requisição \(HTTP \d+\)\.$/i.test(e.message);
}

export function friendlyMessage(err: unknown): string {
  const e = ApiError.from(err);
  if (shouldUseSemanticDefault(e)) {
    return DEFAULT_MESSAGES[e.code] || DEFAULT_MESSAGES.unknown;
  }
  return e.message || DEFAULT_MESSAGES[e.code] || DEFAULT_MESSAGES.unknown;
}

/** Show a toast that matches the error semantics. */
export function toastFromApiError(err: unknown, opts?: { silentCodes?: ApiErrorCode[] }): void {
  const e = ApiError.from(err);
  if (e.code === "canceled") return;
  if (opts?.silentCodes?.includes(e.code)) return;

  const msg = friendlyMessage(e);
  const description = e.requestId ? `ID: ${e.requestId}` : undefined;

  if (e.code === "validation") {
    toast.warning(msg, { description });
    return;
  }
  if (e.code === "server" || e.code === "network" || e.code === "timeout") {
    toast.error(msg, { description });
    return;
  }
  if (e.code === "unauthorized" || e.code === "forbidden") {
    toast.error(msg, { description });
    return;
  }
  toast.error(msg, { description });
}
