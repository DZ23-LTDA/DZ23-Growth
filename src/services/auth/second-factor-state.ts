import { AuthApiClient } from "@/services/auth/auth-api-client";
import { normalizeMePayload } from "@/services/auth/auth-mappers";
import { useAuthStore } from "@/stores/authStore";

/** Pergunta de novo ao servidor o que ainda falta e guarda a resposta na sessão. */
export async function refreshSecondFactor(): Promise<void> {
  const { secondFactor } = normalizeMePayload(await AuthApiClient.me());
  useAuthStore.getState().setSession({ secondFactor });
}
