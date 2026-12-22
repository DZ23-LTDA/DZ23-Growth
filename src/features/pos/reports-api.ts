/**
 * F5-R1 — relatório de vendas do caixa vindo do SERVIDOR (`GET /api/pos/v2/reports/sales` e `.csv`). Substitui a antiga aba
 * "Relatórios" do caixa, que somava as vendas no navegador (saiu na F5-L1). Aqui só HTTP e conferência de formato: totais,
 * cancelamentos, forma de pagamento (troco já tirado do dinheiro), vendedor e produto chegam prontos, em centavos e milésimos
 * inteiros. Resposta fora do contrato vira erro com "Tentar de novo" — nunca um zero inventado.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { PAYMENT_METHODS, type PaymentMethod } from "./api";

export interface PosSalesReportParams {
  /** AAAA-MM-DD (dia em Brasília). */
  from: string;
  to: string;
  shiftId?: string;
  terminalId?: string;
  /** Dono do turno (quem abriu). */
  sellerId?: string;
}

export interface PosSalesReportTotals {
  salesCount: number;
  totalCents: number;
  discountCents: number;
  averageTicketCents: number;
  canceledCount: number;
  canceledTotalCents: number;
}

export interface PosSalesReport {
  from: string;
  to: string;
  timeZone: string;
  generatedAt: string;
  /** "Só os seus": o relatório soma só as vendas dos turnos que a pessoa abriu. */
  ownOnly: boolean;
  filters: { shiftId: string | null; terminalId: string | null; sellerId: string | null };
  totals: PosSalesReportTotals;
  byPayment: Array<{ method: PaymentMethod; salesCount: number; amountCents: number }>;
  bySeller: Array<{ sellerId: string | null; sellerName: string; salesCount: number; totalCents: number; discountCents: number }>;
  byProduct: { count: number; limit: number; items: Array<{ productId: string; name: string; qtyMilli: number; totalCents: number }> };
}

const QUIET = { skipGlobalErrorHandler: true } as const;

function unwrap(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: unknown }).data;
  return raw;
}

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const isCount = (value: unknown): value is number => isInt(value) && value >= 0;
const isText = (value: unknown): value is string => typeof value === "string";
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const METHODS: ReadonlySet<string> = new Set(PAYMENT_METHODS);

/** Confere o contrato do servidor (inteiros seguros, listas, textos). Não soma nem recalcula nada. */
export function isPosSalesReport(value: unknown): value is PosSalesReport {
  if (!isRecord(value) || !isRecord(value.totals) || !isRecord(value.filters) || !isRecord(value.byProduct)) return false;
  const totals = value.totals;
  const product = value.byProduct;
  const filters = value.filters;
  const idOrNull = (field: unknown) => field === null || isText(field);
  return isText(value.from) && isText(value.to) && isText(value.timeZone) && isText(value.generatedAt) && typeof value.ownOnly === "boolean"
    && idOrNull(filters.shiftId) && idOrNull(filters.terminalId) && idOrNull(filters.sellerId)
    && isCount(totals.salesCount) && isInt(totals.totalCents) && isInt(totals.discountCents) && isInt(totals.averageTicketCents)
    && isCount(totals.canceledCount) && isInt(totals.canceledTotalCents)
    && Array.isArray(value.byPayment) && value.byPayment.every((row) => isRecord(row) && isText(row.method) && METHODS.has(row.method) && isCount(row.salesCount) && isInt(row.amountCents))
    && Array.isArray(value.bySeller) && value.bySeller.every((row) => isRecord(row) && (row.sellerId === null || isText(row.sellerId)) && isText(row.sellerName)
      && isCount(row.salesCount) && isInt(row.totalCents) && isInt(row.discountCents))
    && isCount(product.count) && isCount(product.limit) && Array.isArray(product.items)
    && product.items.every((row) => isRecord(row) && isText(row.productId) && isText(row.name) && isInt(row.qtyMilli) && isInt(row.totalCents));
}

function query(params: PosSalesReportParams): Record<string, string> {
  return {
    from: params.from,
    to: params.to,
    ...(params.shiftId ? { shiftId: params.shiftId } : {}),
    ...(params.terminalId ? { terminalId: params.terminalId } : {}),
    ...(params.sellerId ? { sellerId: params.sellerId } : {}),
  };
}

export async function getPosSalesReport(params: PosSalesReportParams): Promise<PosSalesReport> {
  const data = unwrap(await api.get("/api/pos/v2/reports/sales", { query: query(params), ...QUIET }));
  if (!isPosSalesReport(data)) throw new ApiError({ code: "parse", message: "Resposta inválida do relatório de vendas do caixa." });
  return data;
}

/** CSV venda a venda montado pelo servidor (BOM, `;`, cabeçalho fixo): o navegador só salva o arquivo. */
export async function downloadPosSalesReportCsv(params: PosSalesReportParams): Promise<Blob> {
  return api.get<Blob>("/api/pos/v2/reports/sales.csv", { query: query(params), responseType: "blob", ...QUIET });
}

/** Trecho curto e seguro do id (só letras e números) para o nome do arquivo. */
const shortId = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/gu, "").slice(0, 8);

/** Período + filtros ativos no nome: dois CSVs com filtros diferentes nunca se sobrescrevem. */
export function posSalesReportFilename(params: PosSalesReportParams): string {
  const parts = [
    `vendas-caixa-${params.from}-a-${params.to}`,
    ...(params.shiftId ? [`turno-${shortId(params.shiftId)}`] : []),
    ...(params.terminalId ? [`terminal-${shortId(params.terminalId)}`] : []),
    ...(params.sellerId ? [`vendedor-${shortId(params.sellerId)}`] : []),
  ];
  return `${parts.join("-")}.csv`;
}
