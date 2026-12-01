// DZ23 — Public APIs (no key, free) types

import type { BranchSuggestion } from "../../backend/shared/src/business-branch";

export type PublicApiCategory =
  | "address"
  | "company"
  | "finance"
  | "product"
  | "communication"
  | "weather"
  | "byo"
  | "shortcut";

export type PublicApiKind = "public" | "free" | "byo" | "shortcut" | "local";

export type PublicApiStatusLevel = "active" | "offline" | "not_configured" | "cached";

export interface AddressLookupResult {
  cep: string;
  street: string;
  neighborhood: string;
  city: string;
  state: string;
  ibgeCode?: string;
  provider: "viacep" | "brasilapi" | "opencep" | "cache";
}

export interface CnpjLookupResult {
  cnpj: string;
  razaoSocial: string;
  nomeFantasia?: string;
  situacao?: string;
  abertura?: string;
  atividadePrincipal?: string;
  atividadesSecundarias?: string[];
  naturezaJuridica?: string;
  email?: string;
  telefone?: string;
  logradouro?: string;
  numero?: string;
  complemento?: string;
  bairro?: string;
  municipio?: string;
  codigoMunicipioIbge?: string;
  uf?: string;
  cep?: string;
  /** F1-A3: CNAE com código (7 dígitos), como o backend devolve. */
  cnaePrimary?: CnpjCnae;
  cnaeSecondary?: CnpjCnae[];
  legalNature?: string;
  /** Indício de regime pela base pública; `null` quando ela não informa. */
  taxRegimeHint?: CnpjTaxRegimeHint;
  /** Ramo sugerido pelo CNAE (tabela compartilhada em `backend/shared`); `null` = escolha manual. */
  branchSuggestion?: BranchSuggestion | null;
  /** `dz23`: consulta feita pelo backend do DZ23 (o navegador não fala mais com a base pública). */
  provider: "dz23";
}

export interface CnpjCnae {
  code: string;
  description: string;
}

export type CnpjTaxRegimeHint = "mei" | "simples" | "nao_optante" | null;

export interface HolidayInfo {
  date: string;
  name: string;
  type: string;
}

export interface BarcodeLookupResult {
  code: string;
  format: "EAN-8" | "EAN-13" | "GTIN-14" | "unknown";
  name?: string;
  brand?: string;
  status: "valid_local" | "not_found" | "provider";
  provider?: "open_food_facts";
  sourceUrl?: string;
  warning: string;
}

export interface ValidationResult {
  valid: boolean;
  message: string;
  details?: Record<string, string>;
}

export type ByoProviderType = "barcode";

export interface ByoProviderConfig {
  type: ByoProviderType;
  provider: string;
  endpoint?: string;
  apiKeyMasked?: string;
  enabled: boolean;
  updatedAt: string;
}

export interface PublicApiHistoryItem {
  id: string;
  type: string; // cep, cnpj, imei...
  input: string;
  summary: string;
  status: "ok" | "error" | "cache" | "mock";
  provider?: string;
  timestamp: string;
}
