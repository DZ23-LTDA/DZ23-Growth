/**
 * F2-G6 — cliente da API de comissões (F2-C6 + FIX1 + FIX3) e as regras puras da tela.
 *
 * Dinheiro em centavos inteiros (`…Cents`), percentual em pontos-base (`…Bp`), datas `AAAA-MM-DD`.
 * Quem decide é o servidor: a tela só esconde o que o perfil já não pode (seletor de vendedor e
 * botão de pagar) e traduz os códigos de erro em mensagens com a próxima ação.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { formatPercent } from "@/features/pricing/api";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";

export type CommissionEntryKind = "comissao" | "estorno";
export type CommissionEntryStatus = "prevista" | "paga" | "estornada";
export type CommissionBaseMode = "faturamento" | "recebimento";
export type CommissionPayoutStatus = "aberto" | "pago" | "cancelado";

export const ENTRY_STATUSES: readonly CommissionEntryStatus[] = ["prevista", "paga", "estornada"];

export const ENTRY_STATUS_LABELS: Record<CommissionEntryStatus, string> = {
  prevista: "Prevista",
  paga: "Paga",
  estornada: "Estornada",
};

export const BASE_MODE_LABELS: Record<CommissionBaseMode, string> = {
  faturamento: "Faturamento",
  recebimento: "Recebimento",
};

/** Entrada como sai da API (C6): com o liberado e o que falta pagar calculados na leitura. */
export interface CommissionEntry {
  id: string;
  saleId: string;
  saleNumber: number;
  saleIssueDate: string;
  saleItemId: string;
  itemId: string;
  salespersonId: string;
  ruleId: string | null;
  kind: CommissionEntryKind;
  baseMode: CommissionBaseMode;
  baseCents: number;
  percentBp: number;
  amountCents: number;
  ownerId: string;
  reversedEntryId: string | null;
  paidCents: number;
  status: CommissionEntryStatus;
  createdAt: string;
  updatedAt: string;
  releasedCents: number;
  payableCents: number;
}

export interface CommissionSummaryRow {
  salespersonId: string;
  salespersonName: string;
  entryCount: number;
  expectedCents: number;
  releasedCents: number;
  paidCents: number;
  payableCents: number;
}

export interface CommissionTotals {
  expectedCents: number;
  releasedCents: number;
  paidCents: number;
  payableCents: number;
}

export interface CommissionSummary {
  items: CommissionSummaryRow[];
  totals: CommissionTotals;
}

export interface CommissionPayout {
  id: string;
  salespersonId: string;
  periodFrom: string;
  periodTo: string;
  dueDate: string;
  totalCents: number;
  payableRecordId: string;
  status: CommissionPayoutStatus;
  entryCount: number;
}

export interface CommissionListParams {
  from?: string;
  to?: string;
  salespersonId?: string;
  status?: CommissionEntryStatus | "";
  page: number;
  pageSize: number;
}

export interface CommissionListResult {
  items: CommissionEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PayoutRequest {
  salespersonId: string;
  from: string;
  to: string;
  dueDate: string;
}

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) return (value as { data: T }).data;
  return value as T;
}

const ZERO_TOTALS: CommissionTotals = { expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0 };

export async function listCommissions(params: CommissionListParams): Promise<CommissionListResult> {
  const query: Record<string, string | number> = {};
  if (params.from) query.from = params.from;
  if (params.to) query.to = params.to;
  if (params.salespersonId) query.salespersonId = params.salespersonId;
  if (params.status) query.status = params.status;
  query.page = params.page;
  query.pageSize = params.pageSize;
  const data = unwrap<Partial<CommissionListResult>>(await api.get("/api/commissions", { query }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export async function getCommissionSummary(params: { from?: string; to?: string }): Promise<CommissionSummary> {
  const query: Record<string, string> = {};
  if (params.from) query.from = params.from;
  if (params.to) query.to = params.to;
  const data = unwrap<Partial<CommissionSummary>>(await api.get("/api/commissions/summary", { query }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    totals: data?.totals ?? ZERO_TOTALS,
  };
}

/** Paga o liberado de um vendedor no período: cria UM título a pagar no Financeiro. */
export async function createPayout(body: PayoutRequest, idempotencyKey: string): Promise<CommissionPayout> {
  const response = await api.post("/api/commissions/payouts", { ...body, idempotencyKey }, { idempotencyKey });
  return unwrap<{ payout: CommissionPayout }>(response).payout;
}

/** Desfaz o pagamento enquanto o título a pagar está aberto no Financeiro. */
export async function cancelPayout(id: string): Promise<CommissionPayout> {
  const response = await api.post(`/api/commissions/payouts/${encodeURIComponent(id)}/cancel`, {});
  return unwrap<{ payout: CommissionPayout }>(response).payout;
}

/* ------------------------------------------- regras puras -------------------------------------- */

/**
 * Mesma regra do servidor (`commissionOwnerFilter`): dono e concessão de `view` sem "só os seus"
 * veem todas; o resto só as próprias. Sem acesso conhecido, assume o mais restrito (esconde o
 * seletor de vendedor) — o servidor filtra de qualquer jeito.
 */
export function seesOnlyOwnCommissions(access: Pick<EffectiveAccess, "isOwner" | "grants"> | null | undefined): boolean {
  if (!access) return true;
  if (access.isOwner) return false;
  const free = access.grants.some((grant) => grant.resource === "commissions" && grant.actions.includes("view") && grant.ownOnly !== true);
  return !free;
}

const SCOPE_LABELS: Record<string, string> = { geral: "geral", categoria: "categoria", item: "item" };

/** "Regra: item, 10 %" — a regra aplicada na linha; sem regra, o padrão do vendedor. */
export function commissionRuleLabel(entry: Pick<CommissionEntry, "kind" | "ruleId" | "percentBp">, rules: ReadonlyArray<{ id: string; scope: string }>): string {
  if (entry.kind === "estorno") return "Estorno de comissão já paga";
  const percent = formatPercent(entry.percentBp);
  if (entry.ruleId === null) return `Regra: padrão do vendedor, ${percent}`;
  const rule = rules.find((candidate) => candidate.id === entry.ruleId);
  const scope = rule ? SCOPE_LABELS[rule.scope] : undefined;
  return scope ? `Regra: ${scope}, ${percent}` : `Regra: ${percent}`;
}

/**
 * Do dia 1º do mês corrente até hoje. `today` é o dia da EMPRESA (`useBusinessDay`); sem ele (fuso ainda lendo, ou com erro)
 * o período fica vazio e a pessoa escolhe as datas.
 */
export function defaultPeriod(today: string): { from: string; to: string } {
  if (!today) return { from: "", to: "" };
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

/* ------------------------------------------- erros --------------------------------------------- */

/** Códigos que pedem ação no Financeiro (o título já tem baixa). */
const FINANCE_CODES = new Set(["COMMISSION_PAYOUT_ALREADY_PAID", "COMMISSION_PAYOUT_PARTIALLY_PAID"]);

const MESSAGE_BY_CODE: Record<string, string> = {
  ACCESS_OWN_ONLY: "Você só pode pagar as suas próprias comissões.",
  ACCESS_ACTION_DENIED: "O seu perfil de acesso não permite pagar comissões. Peça a quem administra a empresa.",
};

export interface CommissionErrorInfo {
  serverCode: string | undefined;
  message: string;
  /** 422 COMMISSION_NOTHING_TO_PAY: nada liberado no período. */
  nothingToPay: boolean;
  /** 409 de título com baixa: o caminho é estornar no Financeiro. */
  financeAction: boolean;
}

export function commissionErrorInfo(error: unknown): CommissionErrorInfo {
  const apiError = ApiError.from(error);
  const serverCode = typeof apiError.details?.serverCode === "string" ? apiError.details.serverCode : undefined;
  const message = (serverCode && MESSAGE_BY_CODE[serverCode])
    || (apiError.code === "forbidden" ? MESSAGE_BY_CODE.ACCESS_ACTION_DENIED : "")
    || (apiError.code === "network" || apiError.code === "timeout" ? "Sem conexão com o servidor. Confira a internet e tente de novo." : "")
    || apiError.message
    || "Não foi possível concluir. Tente de novo.";
  return {
    serverCode,
    message,
    nothingToPay: serverCode === "COMMISSION_NOTHING_TO_PAY",
    financeAction: serverCode !== undefined && FINANCE_CODES.has(serverCode),
  };
}

/** Link para o título a pagar no Financeiro (abre o registro pela busca, F1-G1). */
export function financeRecordPath(recordId: string): string {
  return `/dashboard/financeiro?registro=${encodeURIComponent(recordId)}`;
}
