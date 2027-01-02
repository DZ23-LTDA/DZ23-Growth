/**
 * F2-G8 — cliente do relatório de vendas (F2-C8) e da ligação Financeiro ↔ venda (F2-C5, F2-FIX7).
 *
 * Dinheiro em centavos inteiros (`…Cents`), datas `AAAA-MM-DD`. Quem calcula é o servidor: a tela
 * não soma vendas nem títulos, só mostra o que veio (e avisa quando `differenceCents` não é zero).
 * Recebíveis sem acesso vêm `null` com `restricted: true` e aparecem como "—" restrito, nunca como 0.
 */
import { api } from "@/lib/api";
import { hojeNoFuso } from "@/lib/date-br";
import { ApiError } from "@/lib/http/ApiError";

export const SALES_REPORT_GROUPS = ["dia", "mes", "vendedor", "cliente", "item"] as const;
export type SalesReportGroupBy = (typeof SALES_REPORT_GROUPS)[number];

export const GROUP_LABELS: Record<SalesReportGroupBy, string> = {
  dia: "Dia",
  mes: "Mês",
  vendedor: "Vendedor",
  cliente: "Cliente",
  item: "Item",
};

/** Título da tabela/gráfico ("Vendas por dia"). */
export const GROUP_TITLES: Record<SalesReportGroupBy, string> = {
  dia: "Vendas por dia",
  mes: "Vendas por mês",
  vendedor: "Vendas por vendedor",
  cliente: "Vendas por cliente",
  item: "Vendas por item",
};

/** Fonte declarada em todo número da seção (A12: o número diz de onde vem). */
export const SALES_REPORT_SOURCE_LABEL = "vendas confirmadas e contas a receber";

export interface SalesReportTotals {
  count: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  averageTicketCents: number;
  receivableOpenCents: number | null;
  receivedCents: number | null;
  /** R27: impostos cobrados por fora do preço; não entram no líquido. Ausente = não houve. */
  taxesOnTopCents?: number;
}

/** R27: juros e multas recebidos em vendas com CBS e IBS, para o contador (só leitura). */
export interface LateCharges {
  items: Array<{ receivedOn: string; documentId: string; documentNumber: string | null; description: string; amountCents: number }>;
  count: number;
  totalCents: number;
  next: number | null;
}

export interface SalesReportGroup {
  key: string;
  label: string;
  count: number;
  netCents: number;
}

export interface SalesReport {
  from: string;
  to: string;
  groupBy: SalesReportGroupBy;
  kind: "venda";
  totals: SalesReportTotals;
  groups: SalesReportGroup[];
  reconciliation: { salesNetCents: number; receivablesCents: number | null; differenceCents: number | null };
  restricted: boolean;
  generatedAt: string;
  source: string;
}

export interface SalesReportParams {
  from: string;
  to: string;
  groupBy: SalesReportGroupBy;
}

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

function reportQuery(params: SalesReportParams) {
  return { from: params.from, to: params.to, groupBy: params.groupBy, kind: "venda" as const };
}

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const isIntOrNull = (value: unknown) => value === null || isInt(value);

/** Confere o contrato da C8: dinheiro em centavos inteiros, recebíveis inteiro ou `null`. */
function isSalesReport(value: unknown): value is SalesReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const report = value as Partial<SalesReport>;
  const totals = report.totals;
  const rec = report.reconciliation;
  return !!totals && !!rec && Array.isArray(report.groups)
    && typeof report.from === "string" && typeof report.to === "string"
    && [totals.count, totals.grossCents, totals.discountCents, totals.netCents, totals.averageTicketCents].every(isInt)
    && (totals.taxesOnTopCents === undefined || isInt(totals.taxesOnTopCents))
    && isIntOrNull(totals.receivableOpenCents) && isIntOrNull(totals.receivedCents)
    && isInt(rec.salesNetCents) && isIntOrNull(rec.receivablesCents) && isIntOrNull(rec.differenceCents)
    && report.groups.every((group) => !!group && typeof group.key === "string" && typeof group.label === "string" && isInt(group.count) && isInt(group.netCents));
}

export async function getLateCharges(params: { from: string; to: string; offset: number }): Promise<LateCharges> {
  return unwrap<LateCharges>(await api.get("/api/sales/late-charges", { query: params, skipGlobalErrorHandler: true }));
}

export async function getSalesReport(params: SalesReportParams): Promise<SalesReport> {
  const data = unwrap<unknown>(await api.get("/api/sales/reports/summary", {
    query: reportQuery(params),
    skipGlobalErrorHandler: true,
  }));
  // Fora do contrato: erro com "Tentar de novo"; nunca um zero inventado nem a tela quebrada.
  if (!isSalesReport(data)) throw new ApiError({ code: "parse", message: "Resposta inválida do relatório de vendas." });
  return data;
}

/** CSV do servidor (BOM, `;`, cabeçalho fixo): o navegador não monta o arquivo. */
export async function downloadSalesReportCsv(params: SalesReportParams): Promise<Blob> {
  return api.get<Blob>("/api/sales/reports/summary.csv", {
    query: reportQuery(params),
    responseType: "blob",
    skipGlobalErrorHandler: true,
  });
}

/** Do dia 1 do mês corrente até hoje, no fuso da EMPRESA (o mesmo dia que o servidor usa). O fuso é obrigatório: sem Brasília por padrão. */
export function monthToDate(now: Date, timeZone: string): { from: string; to: string } {
  const to = hojeNoFuso(timeZone, now);
  return { from: `${to.slice(0, 7)}-01`, to };
}

export const salesReportKeys = {
  all: (companyId: string) => ["sales-reports", companyId] as const,
  summary: (companyId: string, params: SalesReportParams) => ["sales-reports", companyId, "summary", params] as const,
  lateCharges: (companyId: string, from: string, to: string) => ["sales-reports", companyId, "late-charges", from, to] as const,
  partyReceivables: (companyId: string, partyId: string) => ["sales-reports", companyId, "party-receivables", partyId] as const,
};

/* ------------------------------ ligação Financeiro ↔ venda ------------------------------ */

export const SALES_PATH = "/dashboard/vendas";
export const FINANCE_PATH = "/dashboard/financeiro";

/** Detalhe da venda na página Vendas (`?documento=<id>`, F2-G5). */
export function saleDocumentHref(saleId: string): string {
  return `${SALES_PATH}?documento=${encodeURIComponent(saleId)}`;
}

/** Título aberto no Financeiro (`?registro=<id>`, F1-G3). */
export function financeRecordHref(recordId: string): string {
  return `${FINANCE_PATH}?registro=${encodeURIComponent(recordId)}`;
}

export interface SaleOrigin {
  saleId: string;
  saleNumber: number | null;
}

/**
 * Título que nasceu da venda (C5: `origin: 'venda'`, `saleId`, `saleNumber`). Lê o registro do
 * recurso `finance` como veio do servidor; qualquer outra origem devolve `null`.
 */
export function saleOriginOf(record: unknown): SaleOrigin | null {
  if (!record || typeof record !== "object") return null;
  const data = record as Record<string, unknown>;
  if (data.origin !== "venda") return null;
  const saleId = typeof data.saleId === "string" ? data.saleId.trim() : "";
  if (!saleId) return null;
  const raw = data.saleNumber;
  const number = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  return { saleId, saleNumber: Number.isInteger(number) && number > 0 ? number : null };
}

/* ------------------------------ títulos a receber da pessoa (F2-FIX7) ------------------------------ */

export type ReceivableStatus = "aberta" | "vencida" | "paga" | "cancelada";

export interface PartyReceivable {
  id: string;
  description: string;
  amountCents: number;
  paidCents: number;
  openCents: number;
  /** AAAA-MM-DD; null sem vencimento gravado. */
  dueDate: string | null;
  status: ReceivableStatus;
  origin: string | null;
  saleId: string | null;
  saleNumber: number | null;
  installment: number | null;
  installments: number | null;
}

export interface PartyReceivablesPage {
  items: PartyReceivable[];
  total: number;
  page: number;
  pageSize: number;
}

export async function listPartyReceivablesPage(
  partyId: string,
  params: { page: number; pageSize: number },
): Promise<PartyReceivablesPage> {
  const data = unwrap<PartyReceivablesPage>(await api.get(`/api/parties/${encodeURIComponent(partyId)}/receivables`, {
    query: { page: params.page, pageSize: params.pageSize },
    skipGlobalErrorHandler: true,
  }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export const RECEIVABLE_STATUS_LABELS: Record<ReceivableStatus, string> = {
  aberta: "Em aberto",
  vencida: "Vencida",
  paga: "Paga",
  cancelada: "Cancelada",
};

/** "30/11/2026" a partir de AAAA-MM-DD (ou data-hora ISO), sem conversão de fuso. */
export function dateBR(value: string | null | undefined): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "—";
}
