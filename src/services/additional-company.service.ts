import { api, ApiError } from "@/lib/api";

import type { BusinessBranch, BusinessSubtype } from "../../backend/shared/src/business-branch";

/**
 * F2-H1: "Adicionar empresa" no mesmo login (`POST /api/companies/additional`).
 *
 * O servidor cria a empresa no inquilino da sessão (8 perfis prontos, quem pede como dono,
 * configurações e plano operacional) e devolve `{ companyId }`. A troca para ela é a de sempre
 * (`switchTenant`, F1-E1/E2). A mesma `idempotencyKey` devolve a mesma empresa: a tela gera uma por
 * cadastro e repete a mesma numa nova tentativa.
 */
export interface AdditionalCompanyPayload {
  legalName: string;
  tradeName?: string;
  cnpj?: string;
  businessBranch?: BusinessBranch;
  businessSubtype?: BusinessSubtype;
  branchSource?: "cnae" | "manual";
  phone?: string;
  address?: string;
  postalCode?: string;
  city?: string;
  state?: string;
  municipalityCode?: string;
  cnae?: string;
  legalNature?: string;
  registrationStatus?: string;
  idempotencyKey: string;
}

export const AdditionalCompanyApiClient = {
  async create(payload: AdditionalCompanyPayload): Promise<{ companyId: string }> {
    const raw = await api.post<unknown>("/api/companies/additional", payload, {
      skipGlobalErrorHandler: true,
      retry: false,
    });
    const envelope = raw && typeof raw === "object" ? (raw as { success?: boolean; data?: unknown; error?: { message?: string } }) : {};
    if (envelope.success === false) {
      throw new ApiError({
        code: "server",
        message: envelope.error?.message ?? "Não foi possível criar a empresa agora. Tente de novo.",
      });
    }
    const data = "data" in envelope ? envelope.data : raw;
    const companyId = data && typeof data === "object" ? (data as { companyId?: unknown }).companyId : undefined;
    if (typeof companyId !== "string" || !companyId) {
      throw new ApiError({ code: "parse", message: "O servidor não confirmou a empresa nova. Tente de novo." });
    }
    return { companyId };
  },
};
