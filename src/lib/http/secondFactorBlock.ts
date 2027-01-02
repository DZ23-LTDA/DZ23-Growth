import type { ApiError } from "@/lib/http/ApiError";
import { useAuthStore } from "@/stores/authStore";
import type { SecondFactorState } from "@/types/auth";

/** Situações em que o servidor só deixa ativar, confirmar ou reativar. Quem barra é ele; a tela mostra o que fazer. */
export type BlockedStatus = "setup" | "confirm" | "review";

export function blockedStatus(state: SecondFactorState | null | undefined): BlockedStatus | null {
  return state?.status === "setup" || state?.status === "confirm" || state?.status === "review" ? state.status : null;
}

/** O prazo pode acabar com a tela aberta: a recusa do servidor leva à tela de ativar. */
export function notifySecondFactorBlock(error: ApiError): void {
  const { serverCode, status, dueAt } = error.details ?? {};
  if (error.httpStatus !== 403 || (serverCode !== "SECOND_FACTOR_SETUP_REQUIRED" && serverCode !== "SECOND_FACTOR_CONFIRMATION_REQUIRED")) return;
  const recovery = useAuthStore.getState().secondFactor?.recovery ?? null;
  const secondFactor = { required: true, status, dueAt: typeof dueAt === "string" ? dueAt : null, recovery } as SecondFactorState;
  if (blockedStatus(secondFactor)) useAuthStore.getState().setSession({ secondFactor });
}
