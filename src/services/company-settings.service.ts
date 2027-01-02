import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { BusinessBranch, BusinessSubtype } from "../../backend/shared/src/business-branch";

export type { BusinessBranch, BusinessSubtype } from "../../backend/shared/src/business-branch";

/** Origem do ramo: sugerido pelo CNAE ou escolhido na mão (F1-A4). */
export type BranchSource = "cnae" | "manual";

/** Estado do primeiro uso guardado na empresa (F1-A4; a F2 grava as missões dispensadas). */
export interface CompanyOnboardingState {
  dismissedMissions?: string[];
  demoBatchId?: string | null;
}

export interface CompanySettingsDto {
  id?: string;
  tenantId: string;
  companyId: string;
  cnpj?: string;
  legalName?: string;
  tradeName?: string;
  stateRegistration?: string;
  municipalRegistration?: string;
  taxRegime?: string;
  legalNature?: string;
  cnae?: string;
  registrationStatus?: string;
  segment?: string;
  phone?: string;
  email?: string;
  website?: string;
  address?: string;
  addressNumber?: string;
  complement?: string;
  neighborhood?: string;
  postalCode?: string;
  city?: string;
  municipalityCode?: string;
  state?: string;
  country?: string;
  businessHours?: string;
  whatsappOutboundProvider?: "meta_whatsapp" | "evolution";
  fiscalProvider?: "focus_nfe";
  inboxMode?: "sofia" | "human" | "hybrid";
  serviceSettings?: Record<string, unknown>;
  businessBranch?: BusinessBranch;
  businessSubtype?: BusinessSubtype;
  branchSource?: BranchSource;
  /** Preenchido pelo servidor sempre que o ramo é gravado. */
  branchConfirmedAt?: string;
  cnaeSecondary?: string[];
  onboardingState?: CompanyOnboardingState;
  /** Fuso de negócio da empresa (IANA, ex.: America/Sao_Paulo). Muda "hoje", vencimentos e o horário da régua. */
  businessTimezone?: string;
  /** Itens fixados no menu principal (ids de módulo; `[]` quando nada foi fixado). */
  menuPinned?: string[];
  createdBy?: string;
  updatedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CompanyDto {
  id: string;
  tenantId?: string;
  name: string;
  slug: string;
  plan?: string;
  branding?: {
    brandName?: string;
    accent?: string;
    logoUrl?: string;
  };
  status?: string;
  type?: string;
  createdAt: string;
  updatedAt?: string;
}

export type CompanyProfilePatch = {
  name?: string;
  slug?: string;
};

export type CompanySettingsPatch = Partial<
  Pick<
    CompanySettingsDto,
    | "cnpj"
    | "legalName"
    | "tradeName"
    | "stateRegistration"
    | "municipalRegistration"
    | "taxRegime"
    | "legalNature"
    | "cnae"
    | "registrationStatus"
    | "segment"
    | "phone"
    | "email"
    | "website"
    | "address"
    | "addressNumber"
    | "complement"
    | "neighborhood"
    | "postalCode"
    | "city"
    | "municipalityCode"
    | "state"
    | "country"
    | "businessHours"
    | "whatsappOutboundProvider"
    | "fiscalProvider"
    | "inboxMode"
    | "serviceSettings"
  >
> & {
  businessBranch?: BusinessBranch;
  /** null limpa o subtipo. Subtipo de outro ramo volta 400 BRANCH_SUBTYPE_MISMATCH. */
  businessSubtype?: BusinessSubtype | null;
  /** Só junto com businessBranch. */
  branchSource?: BranchSource;
  /** Exige settings.edit. Até 25 ids conhecidos; `[]` desfixa tudo. */
  menuPinned?: string[];
  /** Nome IANA do fuso (America/Manaus…); o servidor recusa nome inválido. */
  businessTimezone?: string;
};

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }

  return value as T;
}

/** R27 DIN-1 (R-DIN-08): o servidor recusou trocar o fuso porque há mês fechado no financeiro. */
export function isTimezoneLocked(error: unknown): error is ApiError {
  return error instanceof ApiError && error.details?.serverCode === "FINANCE_PERIOD_TIMEZONE_LOCKED";
}

export const CompanySettingsApiClient = {
  async updateCompany(companyId: string, patch: CompanyProfilePatch): Promise<CompanyDto> {
    const result = await api.patch<ApiEnvelope<CompanyDto>>(
      `/api/companies/${encodeURIComponent(companyId)}`,
      patch,
      { retry: false, skipGlobalErrorHandler: true },
    );

    return unwrap(result);
  },

  async get(companyId: string): Promise<CompanySettingsDto> {
    const result = await api.get<ApiEnvelope<CompanySettingsDto>>(
      `/api/companies/${encodeURIComponent(companyId)}/settings`,
      { retry: false, skipGlobalErrorHandler: true },
    );

    return unwrap(result);
  },

  async update(companyId: string, patch: CompanySettingsPatch): Promise<CompanySettingsDto> {
    const result = await api.patch<ApiEnvelope<CompanySettingsDto>>(
      `/api/companies/${encodeURIComponent(companyId)}/settings`,
      patch,
      { retry: false, skipGlobalErrorHandler: true },
    );

    return unwrap(result);
  },
};
