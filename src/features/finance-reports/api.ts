/**
 * F3-I5 — fluxo de caixa e DRE gerencial.
 *
 * Consome (servidor):
 *   GET /api/finance/balances                                   (F3-B6) só para saber o "hoje" da empresa (fuso do servidor)
 *   GET /api/finance/cash-flow                                  (F3-B6)
 *   GET /api/finance/dre                                        (F3-B7)
 *   GET|POST /api/finance/dre-layouts, GET|PATCH|DELETE /:id, POST /:id/duplicate   (F3-B7)
 *
 * Só leitura e escrita HTTP: quem decide o acesso e confere os números é o servidor. Dinheiro sempre em centavos inteiros
 * (`*Cents`); no DRE a despesa vem negativa (sinal do razão), no fluxo as saídas vêm como valor positivo.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { DreGroup } from "../../../backend/shared/src/finance";
import { problemMessage, type LayoutProblem } from "./dre-layout";

export type { DreGroup } from "../../../backend/shared/src/finance";

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export type CashGranularity = "dia" | "mes";

export interface CashFlowRow {
  /** `AAAA-MM-DD` (por dia) ou `AAAA-MM` (por mês). */
  period: string;
  openingCents: number;
  realizedInCents: number;
  /** Valor positivo (quanto saiu). */
  realizedOutCents: number;
  plannedInCents: number;
  plannedOutCents: number;
  closingRealizedCents: number;
  closingProjectedCents: number;
}

export interface CashFlowReport {
  granularity: CashGranularity;
  from: string;
  to: string;
  rows: CashFlowRow[];
  /** O que venceu antes de hoje e não foi pago: fora das linhas do passado, num bloco só. */
  overdue: { inCents: number; outCents: number };
  /** O perfil vê só parte da empresa: o relatório soma só o visível. */
  partial: boolean;
  /** `differenceCents` diferente de zero NUNCA é escondido. */
  ledgerCheck: { ledgerCashCents: number; differenceCents: number };
}

export interface CashFlowParams {
  /** Por mês `AAAA-MM`; por dia `AAAA-MM-DD`. */
  from: string;
  to: string;
  granularity: CashGranularity;
  bankAccountIds?: readonly string[];
}

export type DreBasis = "competencia" | "caixa";
export type DreLineKind = "grupos" | "categorias" | "formula" | "titulo";

export interface DreFormulaTerm { key: string; sign: 1 | -1 }

/** Linha como o editor manda: a ordem da lista é a posição. */
export interface DreLineDraft {
  key: string;
  label: string;
  kind: DreLineKind;
  dreGroups: DreGroup[] | null;
  categoryIds: string[] | null;
  formula: { op: "soma"; terms: DreFormulaTerm[] } | null;
  showPercent: boolean;
}

export interface DreLine extends DreLineDraft { id: string; position: number }

export interface DreLayout {
  id: string;
  name: string;
  isDefault: boolean;
  lines: DreLine[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface DreLineResult {
  key: string;
  label: string;
  kind: DreLineKind;
  /** `AAAA-MM` → centavos, todos os meses do período (zero inclusive). */
  months: Record<string, number>;
  totalCents: number;
  /** Total sobre a receita bruta, em pontos-base; `null` sem % na linha ou sem receita. */
  percentOfRevenueBp: number | null;
}

export interface DreReport {
  basis: DreBasis;
  from: string;
  to: string;
  layoutId: string;
  lines: DreLineResult[];
  unclassified: DreLineResult;
  partial: boolean;
  ledgerCheck: { ledgerResultCents: number; reportResultCents: number; differenceCents: number };
  /** Meses do período que continuam com o modelo de antes, porque já estavam fechados quando ele mudou. */
  closedLayoutMonths?: string[];
  /** ICMS, PIS e Cofins das notas de venda nas deduções, menos o crédito das compras. Ausente: por caixa, ou período de antes da regra. `included: false`: filtrada por centro de custo. */
  saleTaxes?: { included: boolean; addedCents: number; months: Record<string, number>; notesCents: number; purchaseCreditCents: number; reformCreditCents?: number; postedCents: number; salesWithoutNote: number; salesWithoutNoteByUnit?: true };
}

export interface DreParams {
  from: string;
  to: string;
  basis: DreBasis;
  layoutId?: string;
  costCenterIds?: readonly string[];
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

const QUIET = { skipGlobalErrorHandler: true } as const;

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const enc = (value: string) => encodeURIComponent(value);

function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/* ------------------------------------------------------------------------------------------------
 * Hoje da empresa
 * ---------------------------------------------------------------------------------------------- */

/**
 * O "hoje" da empresa vem do servidor (a data dos saldos, no fuso da empresa). Sem permissão de contas, sem contas ou com o
 * servidor fora do ar, vale o dia da EMPRESA que a tela já leu do fuso dela (`fallbackDay`, de `useBusinessDay().todayNow`).
 * Fuso ainda sem leitura (dia vazio): erro, nunca um dia de Brasília por chute.
 */
export async function getCompanyToday(canReadBalances: boolean, fallbackDay: () => string): Promise<string> {
  const fallback = (): string => {
    const day = fallbackDay();
    if (!day) throw new Error("O fuso horário da empresa não foi lido; não dá para saber o dia de hoje.");
    return day;
  };
  if (!canReadBalances) return fallback();
  try {
    const data = unwrap<{ accounts?: Array<{ asOf?: unknown }> }>(await api.get("/api/finance/balances", { ...QUIET }));
    const asOf = data?.accounts?.[0]?.asOf;
    if (typeof asOf === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(asOf)) return asOf;
  } catch {
    // sem saldos: vale o dia da empresa
  }
  return fallback();
}
/* ------------------------------------------------------------------------------------------------
 * Fluxo de caixa
 * ---------------------------------------------------------------------------------------------- */

export async function getCashFlow(params: CashFlowParams): Promise<CashFlowReport> {
  const query: Record<string, string> = { from: params.from, to: params.to, granularity: params.granularity };
  if (params.bankAccountIds && params.bankAccountIds.length > 0) query.bankAccountIds = params.bankAccountIds.join(",");
  const data = unwrap<CashFlowReport & { report?: CashFlowReport }>(await api.get("/api/finance/cash-flow", { query, ...QUIET }));
  const report = data.report ?? data;
  // Lote 18 (Codex): resposta sem o corpo do relatório é contrato quebrado — vira erro na tela, nunca "sem dados".
  if (!report || Array.isArray(report) || !Array.isArray(report.rows) || typeof report.ledgerCheck?.differenceCents !== "number") {
    throw new ApiError({ code: "server", httpStatus: 502, message: "O fluxo de caixa veio incompleto do servidor. Tente de novo em instantes." });
  }
  return { ...report, rows: report.rows, overdue: report.overdue ?? { inCents: 0, outCents: 0 }, partial: report.partial === true };
}

/* ------------------------------------------------------------------------------------------------
 * DRE
 * ---------------------------------------------------------------------------------------------- */

export async function getDre(params: DreParams): Promise<DreReport> {
  const query: Record<string, string> = { from: params.from, to: params.to, basis: params.basis };
  if (params.layoutId) query.layoutId = params.layoutId;
  if (params.costCenterIds && params.costCenterIds.length > 0) query.costCenterIds = params.costCenterIds.join(",");
  const data = unwrap<{ report: DreReport }>(await api.get("/api/finance/dre", { query, ...QUIET }));
  return { ...data.report, lines: asList(data.report.lines), partial: data.report.partial === true };
}

export async function listDreLayouts(): Promise<DreLayout[]> {
  const data = unwrap<{ items?: unknown }>(await api.get("/api/finance/dre-layouts", { ...QUIET }));
  return asList<DreLayout>(data?.items);
}

export async function createDreLayout(body: { name: string; lines: DreLineDraft[] }, idempotencyKey: string): Promise<DreLayout> {
  return unwrap<{ layout: DreLayout }>(await api.post("/api/finance/dre-layouts", { idempotencyKey, ...body }, { ...QUIET })).layout;
}

export async function duplicateDreLayout(id: string, name: string, idempotencyKey: string): Promise<DreLayout> {
  return unwrap<{ layout: DreLayout }>(await api.post(`/api/finance/dre-layouts/${enc(id)}/duplicate`, { idempotencyKey, name }, { ...QUIET })).layout;
}

export interface DreLayoutPatch { name?: string; isDefault?: boolean; lines?: DreLineDraft[] }

export async function updateDreLayout(id: string, patch: DreLayoutPatch): Promise<DreLayout> {
  return unwrap<{ layout: DreLayout }>(await api.patch(`/api/finance/dre-layouts/${enc(id)}`, patch, { ...QUIET })).layout;
}

export async function deleteDreLayout(id: string): Promise<void> {
  await api.delete(`/api/finance/dre-layouts/${enc(id)}`, { ...QUIET });
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export interface ReportsErrorInfo {
  message: string;
  serverCode?: string;
  forbidden: boolean;
  /** `DRE_LAYOUT_INVALID`: as linhas que o servidor apontou, cada uma com a explicação. */
  problems?: LayoutProblem[];
}

const GENERIC = "Não foi possível concluir agora. Tente de novo em instantes.";

export function reportsErrorInfo(error: unknown): ReportsErrorInfo {
  if (!(error instanceof ApiError)) return { message: GENERIC, forbidden: false };
  const code = error.details?.serverCode;
  const serverCode = typeof code === "string" ? code : undefined;
  const raw = error.details?.errors;
  const problems = Array.isArray(raw)
    ? raw.flatMap((item): LayoutProblem[] => {
        const entry = item as { key?: unknown; code?: unknown };
        return typeof entry.key === "string" && typeof entry.code === "string"
          ? [{ key: entry.key, code: entry.code as LayoutProblem["code"], message: problemMessage(entry.code) }]
          : [];
      })
    : [];
  return {
    message: error.message.trim() !== "" ? error.message : GENERIC,
    forbidden: error.httpStatus === 403 || error.code === "forbidden",
    ...(serverCode ? { serverCode } : {}),
    ...(problems.length > 0 ? { problems } : {}),
  };
}
