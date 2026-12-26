/**
 * F2-G1 — clientes, fornecedores e transportadoras no domínio novo (`/api/parties`, F2-B3).
 *
 * Só leitura e escrita HTTP; quem decide o acesso é o servidor. Dinheiro sempre em centavos
 * inteiros (`*Cents`), como a API devolve.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { AccessResource } from "@/features/access/useAccess";

import type { ForeignTaxIdAbsenceReason } from "../../../backend/shared/src/pais-bacen";
import type { BuyerType } from "../../../backend/shared/src/public-buyer";

export const PARTY_ROLES = ["customer", "supplier", "carrier"] as const;
export type PartyRole = (typeof PARTY_ROLES)[number];
export type PartyKind = "pf" | "pj" | "estrangeiro";
export type TaxpayerIndicator = "contribuinte" | "isento" | "nao_contribuinte";
export type PartyCreditStatus = "sem_consulta" | "ok" | "atencao" | "bloqueado";
export type PartyAddressKind = "principal" | "cobranca" | "entrega";

/** CPF de quem a pessoa não edita chega mascarado (`***.456.789-**`, F2-B3). */
export interface PartyDocument {
  kind: "cpf" | "cnpj";
  value: string;
  masked?: true;
}

export interface PartyAddress {
  id?: string;
  kind: PartyAddressKind;
  postalCode?: string;
  street?: string;
  number?: string;
  complement?: string;
  district?: string;
  city?: string;
  cityIbge?: string;
  state?: string;
  /** ISO 3166-1 alfa-2 (`BR` quando o servidor não traz). */
  country?: string;
  /** F4 (ONB-T16): país na tabela do Banco Central (4 dígitos, escolhido no cadastro; 1058 só com `BR`). */
  countryBacen?: string;
}

export interface PartyContact {
  id?: string;
  name: string;
  role?: string;
  email?: string;
  phone?: string;
  isBilling?: boolean;
}

export interface Party {
  id: string;
  kind: PartyKind;
  roles: PartyRole[];
  name: string;
  tradeName?: string;
  document?: PartyDocument;
  stateRegistration?: string;
  stateRegistrationUf?: string;
  municipalRegistration?: string;
  /** R27 (P9): particular ou o ente público (só empresa); ausente = ninguém respondeu. */
  buyerType?: BuyerType;
  /** F4 (ONB-T16): NIF de quem mora no exterior (só `kind` estrangeiro; até 40 caracteres). Nunca junto do motivo. */
  foreignTaxId?: string;
  /** F4 (ONB-T16): motivo de não ter o NIF (0 não informado na nota de origem, 1 dispensado, 2 não exigência). */
  foreignTaxIdAbsenceReason?: ForeignTaxIdAbsenceReason;
  taxpayerIndicator: TaxpayerIndicator;
  email?: string;
  phone?: string;
  mobile?: string;
  birthDate?: string;
  notes?: string;
  tags: string[];
  addresses: PartyAddress[];
  contacts: PartyContact[];
  creditLimitCents: number | null;
  creditStatus: PartyCreditStatus;
  defaultPriceListId?: string;
  defaultSalespersonId?: string;
  paymentTermsDays?: number;
  active: boolean;
  ownerId: string;
  isDemo: boolean;
  /** LGPD (F2-H3): data da anonimização. */
  anonymizedAt?: string;
  /** AAAA-MM-DD: até quando o mínimo legal fica guardado. */
  retentionUntil?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PartyListParams {
  role: PartyRole;
  q?: string;
  tag?: string;
  active?: boolean;
  page: number;
  pageSize: number;
}

export interface PartyListResult {
  items: Party[];
  total: number;
  page: number;
  pageSize: number;
}

/** Corpo do POST/PATCH (o PATCH aceita `null` para limpar). */
export type PartyWriteBody = Record<string, unknown>;

export type PartySummarySection = "sales" | "receivables" | "credit_checks";

/** `GET /api/parties/:id/summary` (F2-C8). Parte sem acesso vem `null` e entra em `restricted`. */
export interface PartySummary {
  partyId: string;
  salesCount: number | null;
  lastSaleAt: string | null;
  totalSoldCents: number | null;
  openReceivablesCents: number | null;
  overdueReceivablesCents: number | null;
  quotesOpen: number | null;
  /** `null` para pessoa anonimizada (LGPD). */
  creditStatus: PartyCreditStatus | null;
  lastCreditCheckAt: string | null;
  anonymized: boolean;
  restricted: PartySummarySection[];
}

export type CreditRiskBand = "baixo" | "medio" | "alto" | "indisponivel";
export type CreditRecommendation = "aprovar" | "analisar" | "recusar";

export interface CreditCheck {
  id: string;
  partyId: string;
  provider: string;
  protocol: string;
  checkedAt: string;
  score: number | null;
  riskBand: CreditRiskBand;
  negativeRecords: { count: number; totalCents: number };
  protests: { count: number; totalCents: number };
  lawsuits: { count: number } | null;
  bankruptcy: boolean | null;
  recommendation: CreditRecommendation;
  createdAt: string;
}

export interface CreditCheckResult {
  check: CreditCheck;
  /** Consulta de menos de 30 dias devolvida sem nova cobrança. */
  reused: boolean;
}

export type SalesDocumentKind = "orcamento" | "pedido" | "venda";

/** Resumo de um documento de venda (`GET /api/sales/documents?partyId=`, F2-C4). */
export interface PartySalesDocument {
  id: string;
  kind: SalesDocumentKind;
  number: number;
  status: string;
  issueDate: string;
  totals: { totalCents: number };
}

export interface NamedOption {
  id: string;
  name: string;
}

/** Recurso de acesso de cada papel: cliente → customers; fornecedor e transportadora → suppliers. */
export function resourceOfRole(role: PartyRole): AccessResource {
  return role === "customer" ? "customers" : "suppliers";
}

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
export function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) {
    return (raw as { data: T }).data;
  }
  return raw as T;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

export async function listParties(params: PartyListParams): Promise<PartyListResult> {
  const query: Record<string, string | number | boolean> = {
    role: params.role,
    page: params.page,
    pageSize: params.pageSize,
  };
  if (params.q && params.q.trim()) query.q = params.q.trim();
  if (params.tag && params.tag.trim()) query.tag = params.tag.trim();
  if (params.active !== undefined) query.active = params.active ? "true" : "false";
  const data = unwrap<PartyListResult>(await api.get("/api/parties", { query }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export async function getParty(id: string): Promise<Party> {
  return unwrap<Party>(await api.get(`/api/parties/${enc(id)}`));
}

export async function createParty(body: PartyWriteBody): Promise<Party> {
  return unwrap<Party>(await api.post("/api/parties", body, { skipGlobalErrorHandler: true }));
}

export async function updateParty(id: string, body: PartyWriteBody): Promise<Party> {
  return unwrap<Party>(await api.patch(`/api/parties/${enc(id)}`, body, { skipGlobalErrorHandler: true }));
}

export async function deleteParty(id: string): Promise<void> {
  await api.delete(`/api/parties/${enc(id)}`, { skipGlobalErrorHandler: true });
}

export async function getPartySummary(id: string): Promise<PartySummary> {
  return unwrap<PartySummary>(await api.get(`/api/parties/${enc(id)}/summary`, { skipGlobalErrorHandler: true }));
}

export async function listCreditChecks(partyId: string): Promise<CreditCheck[]> {
  const data = unwrap<{ items?: CreditCheck[] }>(
    await api.get(`/api/parties/${enc(partyId)}/credit-checks`, { skipGlobalErrorHandler: true }),
  );
  return Array.isArray(data?.items) ? data.items : [];
}

export async function requestCreditCheck(
  partyId: string,
  input: { force?: boolean; idempotencyKey: string },
): Promise<CreditCheckResult> {
  const body = { confirmCost: true, idempotencyKey: input.idempotencyKey, ...(input.force ? { force: true } : {}) };
  return unwrap<CreditCheckResult>(
    await api.post(`/api/parties/${enc(partyId)}/credit-checks`, body, { skipGlobalErrorHandler: true }),
  );
}

export async function listPartySales(partyId: string): Promise<PartySalesDocument[]> {
  const data = unwrap<{ items?: PartySalesDocument[] }>(
    await api.get("/api/sales/documents", { query: { partyId, pageSize: 50 }, skipGlobalErrorHandler: true }),
  );
  return Array.isArray(data?.items) ? data.items : [];
}

/** LGPD (F2-H3): exportação dos dados do titular (exige `privacy_requests.approve`). */
export async function exportPersonalData(partyId: string): Promise<unknown> {
  return unwrap<unknown>(await api.get(`/api/parties/${enc(partyId)}/personal-data`, { skipGlobalErrorHandler: true }));
}

export async function listPriceLists(): Promise<NamedOption[]> {
  const data = unwrap<{ items?: NamedOption[] }>(await api.get("/api/price-lists", { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function listSalespeople(): Promise<NamedOption[]> {
  const data = unwrap<{ items?: NamedOption[] }>(await api.get("/api/salespeople", { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

/** Código do servidor (`details.serverCode`) de um erro da API. */
export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

/**
 * 409 de documento já cadastrado. Só quem pode ver o cadastro existente recebe o id e o nome
 * (`PARTY_DOCUMENT_DUPLICATE`); os demais recebem `PARTY_DOCUMENT_UNAVAILABLE`, genérico (F2-FIX2):
 * a tela não sugere que o documento existe.
 */
export type DuplicateDocument =
  | { kind: "duplicate"; existingId: string; existingName?: string; message: string }
  | { kind: "unavailable"; message: string };

export function duplicateDocumentOf(error: unknown): DuplicateDocument | null {
  if (!(error instanceof ApiError) || error.httpStatus !== 409) return null;
  const code = serverCodeOf(error);
  if (code === "PARTY_DOCUMENT_DUPLICATE") {
    const existingId = error.details?.existingId;
    const existingName = error.details?.existingName;
    if (typeof existingId === "string" && existingId) {
      return {
        kind: "duplicate",
        existingId,
        ...(typeof existingName === "string" && existingName ? { existingName } : {}),
        message: error.message,
      };
    }
    return { kind: "unavailable", message: "Não foi possível usar este documento. Peça a quem administra os cadastros." };
  }
  if (code === "PARTY_DOCUMENT_UNAVAILABLE") {
    return { kind: "unavailable", message: error.message || "Não foi possível usar este documento. Peça a quem administra os cadastros." };
  }
  return null;
}
