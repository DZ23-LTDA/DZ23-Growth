// DZ23 — Public APIs (no key, free) types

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
  provider: "brasilapi" | "cache";
}

export interface BankInfo {
  ispb: string;
  name: string;
  code: number | null;
  fullName: string;
}

export interface HolidayInfo {
  date: string;
  name: string;
  type: string;
}

export interface RateInfo {
  code: number;
  name: string;
  value: number;
  date: string;
  unit?: string;
}

export interface DddInfo {
  ddd: string;
  state: string;
  cities: string[];
}

export interface IbgeState {
  id: number;
  sigla: string;
  nome: string;
}

export interface IbgeCity {
  id: number;
  nome: string;
  uf: string;
}

export interface CurrencyRate {
  code: string; // USD, EUR, etc
  name: string;
  bid: number;
  ask: number;
  date: string;
  provider: "awesomeapi";
}

export interface WeatherResult {
  city: string;
  latitude: number;
  longitude: number;
  temperatureC: number;
  windKmh: number;
  weatherCode: number;
  summary: string;
  provider: "open-meteo" | "cache";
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

export type PublicApiId =
  | "viacep"
  | "brasilapi"
  | "opencep"
  | "bcb"
  | "ibge"
  | "awesomeapi"
  | "open-meteo";

export interface PublicApiStatus {
  id: PublicApiId;
  label: string;
  description: string;
  ok: boolean | null;
  lastCheckedAt?: string;
  latencyMs?: number;
  error?: string;
}
