import { api, ApiError } from "@/lib/api";

import type { AuthResponseData } from "./auth-api-client";

/**
 * F1-E2: troca de empresa NO SERVIDOR (F1-E1, `POST /api/auth/session/company`).
 *
 * O servidor valida o vínculo, revoga a sessão atual e devolve o corpo do `/api/auth/me` já no
 * escopo da empresa nova, com `accessToken`, `expiresAt` e `sessionId` novos. O cookie de refresh
 * também é trocado na resposta (por isso `credentials: "include"`, o padrão do `api`).
 */
export const CompanySessionApiClient = {
  async switchCompany(companyId: string): Promise<AuthResponseData> {
    const raw = await api.post<unknown>(
      "/api/auth/session/company",
      { companyId },
      { skipGlobalErrorHandler: true, retry: false },
    );
    const envelope = raw && typeof raw === "object" ? (raw as { success?: boolean; data?: unknown; error?: { message?: string } }) : {};
    if (envelope.success === false) {
      throw new ApiError({
        code: "server",
        message: envelope.error?.message ?? "Não foi possível trocar de empresa agora. Tente de novo.",
      });
    }
    const data = "data" in envelope ? envelope.data : raw;
    if (!data || typeof data !== "object" || typeof (data as { accessToken?: unknown }).accessToken !== "string") {
      throw new ApiError({
        code: "parse",
        message: "O servidor não confirmou a troca de empresa. Tente de novo.",
      });
    }
    // F1-FIX5: a sessão nova precisa ser DA empresa pedida. Sem `activeCompanyId` igual ao pedido,
    // não é troca: erro, e a tela continua na empresa atual.
    if ((data as { activeCompanyId?: unknown }).activeCompanyId !== companyId) {
      throw new ApiError({
        code: "parse",
        message: "O servidor não confirmou a troca de empresa. Tente de novo.",
      });
    }
    return data as AuthResponseData;
  },
};
