/**
 * F5-D7 — cliente do Caixa (PDV v2): terminais, turno, venda, TEF e pendências da venda offline (`/api/pos/v2/*`, D1–D6).
 *
 * Troca o adaptador antigo (reais, `/api/pos/*`) pelo novo em centavos inteiros (`*Cents`) e milésimos (`*QtyMilli`) — decisão
 * J-5 da onda 6. Só HTTP: total, troco conferido, esperado do fechamento, estado do turno e quem pode o quê são do servidor.
 * Nenhum dado de cartão passa por aqui (só bandeira, NSU, autorização, parcelas e os 4 últimos dígitos). Toda escrita leva a
 * chave de envio no corpo (`idempotencyKey`, 16–128) ou a chave derivada da venda (`deviceId` + `clientSaleId`).
 *
 * Falha de rede/tempo marca a conexão como caída (`markConnection(true)`): o selo "Sem internet" vem dessa detecção (D6), não de
 * um interruptor.
 */
import type { ScaleLabelFormat } from "@/components/pos/scale-label";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { markConnection } from "./connection-state";

import type { PaymentNotice } from "@/features/fiscal/PaymentNoticeStrip";

/* ------------------------------------------------------------------------------------------------
 * Tipos (espelham as respostas do servidor)
 * ---------------------------------------------------------------------------------------------- */

export const PAYMENT_METHODS = ["dinheiro", "pix", "debito", "credito", "vale", "voucher", "fiado", "crediario", "link"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type CardMethod = "debito" | "credito";

export type ShiftStatus = "aberto" | "fechando" | "fechado" | "divergente";

export interface PosTerminal {
  id: string;
  companyId: string;
  businessUnitId: string | null;
  establishmentId: string | null;
  name: string;
  code: string;
  defaultLocationId: string | null;
  active: boolean;
  isLegacyDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Shift {
  id: string;
  terminalId: string | null;
  businessUnitId: string | null;
  operator: string;
  ownerId: string | null;
  status: ShiftStatus;
  initialAmountCents: number;
  expectedAmountCents: number | null;
  informedAmountCents: number | null;
  differenceCents: number | null;
  version: number;
  openedAt: string;
  closedAt: string | null;
  closingSeq: number;
  /**
   * P-D7-a — números do turno calculados pelo SERVIDOR (inteiros; cancelada fora do total; ticket médio com meio para o par).
   * Vem em `GET /api/pos/v2/shifts/:id` e `/current`; ausente em respostas antigas (a tela então não mostra o resumo).
   */
  summary?: ShiftSummary;
}

export interface ShiftSummary {
  salesCount: number;
  canceledCount: number;
  totalSoldCents: number;
  averageTicketCents: number;
}

export interface ClosingLine {
  method: PaymentMethod;
  expectedCents: number;
  informedCents: number;
  differenceCents: number;
  justification: string | null;
}

export interface Closing { closingSeq: number; lines: ClosingLine[] }

export interface GuardCards { approvedWithoutSale: number; pendente: number; incerta: number }
export interface GuardDevice { deviceId: string; pendingCount: number; lastHeartbeatAt: string | null; oldestSoldAt: string | null }

export interface ClosingPreview {
  shift: Shift;
  /** Fechamento cego: o esperado só aparece depois que a contagem é gravada. */
  blind: boolean;
  lines: Array<{ method: PaymentMethod; expectedCents: number | null }>;
  previewHash: string;
  /** FIX-O10B: `cards` = cobranças de cartão do turno que seguram o fechamento (aprovada sem venda, pendente, incerta). */
  guard: { allowed: boolean; devices: GuardDevice[]; cards?: GuardCards };
  forceClosePreviewHash: string;
}

export interface ShiftDetail {
  shift: Shift;
  closing: Closing | null;
  divergenceAccepted: boolean;
  reopenPreviewHash: string | null;
  acceptDivergencePreviewHash: string | null;
}

export type ShiftEventType =
  | "aberto" | "suprimento" | "sangria" | "fechamento_iniciado" | "fechamento_cancelado" | "fechamento" | "fechamento_forcado"
  | "reabertura" | "divergencia_aceita" | "venda_apos_fechamento" | "estorno_venda";

export interface ShiftEvent {
  id: string;
  eventType: ShiftEventType;
  closingSeq: number | null;
  amountCents: number | null;
  reason: string | null;
  approvedBy: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  createdBy: string;
}

export interface ShiftHistory { shift: Shift; events: ShiftEvent[]; closings: Closing[] }

export interface InformedLine { method: PaymentMethod; informedCents: number; justification?: string }

export interface SaleItemInput { productId: string; qtyMilli: number; unitPriceCents: number; discountCents: number }

export interface SalePreview {
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  lines: Array<{ productId: string; totalCents: number; available: boolean }>;
}

export interface SalePaymentInput { method: PaymentMethod; amountCents: number; installments?: number; tefTransactionId?: string }

export interface SaleFinalizeInput {
  deviceId: string;
  clientSaleId: string;
  terminalId: string;
  shiftId: string;
  items: SaleItemInput[];
  discountCents: number;
  payments: SalePaymentInput[];
  changeCents: number;
  clientId?: string;
  vendor?: string;
  observations?: string;
}

export interface PosSale {
  id: string;
  terminalId: string | null;
  shiftId: string;
  businessUnitId: string | null;
  ownerId: string | null;
  clientId: string | null;
  vendor: string | null;
  observations: string | null;
  items: Array<{ productId: string; name: string; qtyMilli: number; unitPriceCents: number; discountCents: number; totalCents: number; lotId: string | null; priceDivergenceCents: number | null; stockPending: boolean }>;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  changeCents: number;
  payments: Array<{ method: PaymentMethod; amountCents: number; installments: number | null }>;
  status: "concluida" | "cancelada";
  createdAt: string;
  /** A hora em que a venda sem internet foi feita; `null` = venda com internet. `createdAt` é a hora em que ela chegou ao servidor. */
  soldOfflineAt?: string | null;
  createdBy: string | null;
  cancelReason: string | null;
  canceledAt: string | null;
  canceledBy: string | null;
  fiscal: { canIssue: boolean; reason?: string };
}

export const RECEIPT_PAPERS = ["80mm", "58mm", "a4"] as const;
export type ReceiptPaper = (typeof RECEIPT_PAPERS)[number];

/** Quem vende, como sai no topo do comprovante, e o fuso da empresa. O aparelho guarda para imprimir sem internet. */
export interface ReceiptHeader {
  timeZone: string;
  terminal: string | null;
  company: { name: string; legalName: string | null; unit: string | null; document: string | null; address: string | null; phone: string | null };
}

/** FIX-F6-FINAL: comprovante da venda, pronto do servidor (CPF já mascarado; nada de custo). Não é documento fiscal. */
export interface PosReceipt extends ReceiptHeader {
  saleId: string;
  status: "concluida" | "cancelada";
  soldAt: string;
  offline: boolean;
  operator: string | null;
  vendor: string | null;
  client: { name: string; document: string | null } | null;
  clientHidden: boolean;
  items: Array<{ name: string; qtyMilli: number; unitPriceCents: number; discountCents: number; totalCents: number }>;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  payments: Array<{ method: PaymentMethod; amountCents: number; installments: number | null }>;
  changeCents: number;
  observations: string | null;
  canceled: { at: string | null; reason: string | null } | null;
  /** Impressões já registradas: zero = a próxima é a primeira via. */
  prints: number;
}

export interface SaleCancelPreview { sale: PosSale; refundCashCents: number; cardTransactionIds: string[]; previewHash: string }

export type CardTransactionStatus = "pendente" | "aprovada" | "negada" | "cancelada" | "incerta";

export interface CardTransaction {
  id: string;
  terminalId: string;
  shiftId: string;
  cartRef: string;
  provider: string;
  method: CardMethod;
  installments: number;
  amountCents: number;
  status: CardTransactionStatus;
  pendingOperation: "autorizacao" | "cancelamento" | null;
  brand: string | null;
  nsu: string | null;
  authorizationCode: string | null;
  cardLast4: string | null;
  declineReason: string | null;
  saleId: string | null;
  uncertainSince: string | null;
  createdAt: string;
}

export interface TefConnection { provider: string; connected: boolean; simulator: boolean; message: string }

/** P-D7-b — resumo da maquininha no turno, do servidor (`feeCents` só para quem vê custo). Nada é somado no navegador. */
export interface TefMethodSummary { count: number; amountCents: number; feeCents?: number }
export interface TefShiftSummary {
  approved: Partial<Record<CardMethod, TefMethodSummary>>;
  open: { pendente: number; incerta: number; desfazendo: number };
  approvedWithoutSale: number;
}

/** P-D7-c — Configurações › Caixa (`pos_settings`, empresa inteira). `updatedAt` é a versão (409 `POS_SETTINGS_STALE`). */
export interface PosSettings {
  offlineSalesEnabled: boolean;
  blindClosing: boolean;
  /** Formato da etiqueta de balança (o mesmo objeto do leitor); `null` = o padrão (preço, código 1–5, valor 7–11). */
  scaleLabelFormat: ScaleLabelFormat | null;
  /** Versão (ISO); `null` = a empresa ainda não gravou nada. */
  updatedAt: string | null;
}

export interface PosSettingsInput {
  idempotencyKey: string;
  offlineSalesEnabled: boolean;
  blindClosing: boolean;
  scaleLabelFormat: ScaleLabelFormat | null;
  expectedUpdatedAt: string | null;
}

export type OfflineSaleState = "aceita" | "pendencia_estoque" | "recusada";

export type OfflineConflict =
  | { kind: "preco"; productId: string; catalogCents: number; chargedCents: number; divergenceCents: number }
  | { kind: "estoque"; productIds: string[] }
  | { kind: "catalogo_ausente"; productIds: string[] }
  | { kind: "relogio_divergente"; declaredSoldAt: string; businessSoldAt: string }
  | { kind: "cliente_removido" }
  | { kind: "comprador_publico"; code: string; message: string; nextStep: string }
  /** SEG-13: aviso de venda fora do costume; o servidor só manda a quem aprova as vendas da empresa. */
  | { kind: "fora_do_normal"; reasons: string[] };

/** SEG-13: aprovação da venda que ficou abaixo da alçada de desconto (diffCents = quanto abaixo do catálogo). */
export interface OfflineSaleApproval {
  state: "pendente" | "aprovada" | "contestada";
  diffCents: number;
  decidedAt: string | null;
  decidedBy: string | null;
  reason: string | null;
}

export interface OfflineSaleView {
  id: string;
  deviceId: string;
  clientSaleId: string;
  terminalId: string | null;
  shiftId: string | null;
  saleId: string | null;
  soldAt: string;
  receivedAt: string;
  state: OfflineSaleState;
  reasonCode: string | null;
  reasonMessage: string | null;
  conflicts: OfflineConflict[];
  lateSync: boolean;
  resolvedAt: string | null;
  resolution: "baixada" | "estornada" | null;
  approval?: OfflineSaleApproval | null;
  /** Operador do turno em que a venda foi feita. */
  operatorName?: string | null;
  productIds: string[];
}

export interface OfflineResolvePreview {
  offlineSale: OfflineSaleView;
  stockNowPreviewHash: string | null;
  cancelPreview: SaleCancelPreview | null;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export interface PosErrorInfo {
  message: string;
  serverCode: string | null;
  httpStatus: number | null;
  details: Record<string, unknown>;
  forbidden: boolean;
  network: boolean;
}

const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";

export function posErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes."): PosErrorInfo {
  if (error instanceof Error && !(error instanceof ApiError) && "code" in error && typeof (error as { code: unknown }).code === "string") {
    // Recusa local da venda offline (OfflineBlockedError): já vem em português com a próxima ação.
    return { message: error.message, serverCode: (error as { code: string }).code, httpStatus: null, details: {}, forbidden: false, network: false };
  }
  const failure = ApiError.from(error);
  const details = (failure.details ?? {}) as Record<string, unknown>;
  const serverCode = typeof details.serverCode === "string" ? details.serverCode : null;
  const status = failure.httpStatus ?? null;
  const network = failure.code === "network" || failure.code === "timeout" || status === 0;
  return {
    message: network ? NETWORK_DOWN : (failure.message?.trim() || fallback),
    serverCode,
    httpStatus: status,
    details,
    forbidden: status === 403 || failure.code === "forbidden",
    network,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Chamadas
 * ---------------------------------------------------------------------------------------------- */

const enc = encodeURIComponent;
/** Tempo do envio da venda: passou disto, a venda vai para a fila (mesma chave) se a venda offline estiver ligada. */
export const SALE_TIMEOUT_MS = 8_000;

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const quiet = { skipGlobalErrorHandler: true } as const;

/** Envolve a chamada: rede/tempo esgotado → "sem internet" detectado; resposta → conexão de volta. */
async function call<T>(work: () => Promise<unknown>): Promise<T> {
  try {
    const result = unwrap<T>(await work());
    markConnection(false);
    return result;
  } catch (error) {
    // Só rede ou tempo esgotado contam como "sem internet" (um 5xx é o servidor, não a conexão do aparelho).
    if (error instanceof ApiError && (error.code === "network" || error.code === "timeout")) markConnection(true);
    throw error;
  }
}

/* Terminais */

export async function listTerminals(): Promise<PosTerminal[]> {
  const data = await call<{ items?: PosTerminal[] }>(() => api.get("/api/pos/v2/terminals", quiet));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function createTerminal(input: { idempotencyKey: string; name: string; code: string }): Promise<PosTerminal> {
  return (await call<{ terminal: PosTerminal }>(() => api.post("/api/pos/v2/terminals", input, quiet))).terminal;
}

export async function updateTerminal(id: string, patch: { name?: string; active?: boolean }): Promise<PosTerminal> {
  return (await call<{ terminal: PosTerminal }>(() => api.patch(`/api/pos/v2/terminals/${enc(id)}`, patch, quiet))).terminal;
}

/* Turno */

export async function getCurrentShift(terminalId: string): Promise<Shift | null> {
  return (await call<{ shift: Shift | null }>(() => api.get("/api/pos/v2/shifts/current", { query: { terminalId }, ...quiet }))).shift ?? null;
}

export function getShift(id: string): Promise<ShiftDetail> {
  return call<ShiftDetail>(() => api.get(`/api/pos/v2/shifts/${enc(id)}`, quiet));
}

export async function getShiftHistory(id: string): Promise<ShiftHistory> {
  const data = await call<ShiftHistory>(() => api.get(`/api/pos/v2/shifts/${enc(id)}/history`, quiet));
  return { ...data, events: Array.isArray(data?.events) ? data.events : [], closings: Array.isArray(data?.closings) ? data.closings : [] };
}

export function getClosingPreview(id: string): Promise<ClosingPreview> {
  return call<ClosingPreview>(() => api.get(`/api/pos/v2/shifts/${enc(id)}/closing-preview`, quiet));
}

export interface FiscalBlock {
  readinessHash: string;
  reasons: Array<{ code: string; model?: string | null; message: string; nextStep: string }>;
}

/** R27: a abertura recusada porque as notas do caixa não estão saindo traz os motivos e a chave da ciência. */
export function shiftFiscalBlock(info: PosErrorInfo): FiscalBlock | null {
  const { readinessHash, reasons } = info.details as Partial<FiscalBlock>;
  return info.serverCode === "POS_SHIFT_FISCAL_NOT_READY" && typeof readinessHash === "string" ? { readinessHash, reasons: Array.isArray(reasons) ? reasons : [] } : null;
}

export async function openShift(input: { idempotencyKey: string; terminalId: string; initialAmountCents: number; operator: string; acknowledgeFiscalBlock?: { readinessHash: string } }): Promise<Shift> {
  return (await call<{ shift: Shift }>(() => api.post("/api/pos/v2/shifts", input, quiet))).shift;
}

export function registerCashMovement(shiftId: string, input: { idempotencyKey: string; type: "sangria" | "suprimento"; amountCents: number; reason: string }) {
  return call<{ movement: { id: string; amountCents: number }; shift: Shift }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/cash-movements`, input, quiet));
}

export async function startClosing(shiftId: string, idempotencyKey: string): Promise<Shift> {
  return (await call<{ shift: Shift }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/start-closing`, { idempotencyKey }, quiet))).shift;
}

export async function cancelClosing(shiftId: string, idempotencyKey: string): Promise<Shift> {
  return (await call<{ shift: Shift }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/cancel-closing`, { idempotencyKey }, quiet))).shift;
}

export function closeShift(shiftId: string, input: { idempotencyKey: string; previewHash: string; informed: InformedLine[] }) {
  return call<{ shift: Shift; closing: Closing }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/close`, input, quiet));
}

export function forceCloseShift(shiftId: string, input: { idempotencyKey: string; previewHash: string; reason: string; informed: InformedLine[] }) {
  return call<{ shift: Shift; closing: Closing }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/force-close`, input, quiet));
}

export async function reopenShift(shiftId: string, input: { idempotencyKey: string; previewHash: string; reason: string }): Promise<Shift> {
  return (await call<{ shift: Shift }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/reopen`, input, quiet))).shift;
}

export async function acceptDivergence(shiftId: string, input: { idempotencyKey: string; previewHash: string; reason: string }): Promise<Shift> {
  return (await call<{ shift: Shift }>(() => api.post(`/api/pos/v2/shifts/${enc(shiftId)}/accept-divergence`, input, quiet))).shift;
}

/* Venda */

export async function previewSale(input: { terminalId: string; shiftId: string; items: SaleItemInput[]; discountCents: number; clientId?: string }): Promise<SalePreview> {
  return (await call<{ preview: SalePreview }>(() => api.post("/api/pos/v2/sales/preview", input, quiet))).preview;
}

export async function finalizeSale(input: SaleFinalizeInput): Promise<{ sale: PosSale; replayed: boolean }> {
  return call<{ sale: PosSale; replayed: boolean }>(() => api.post("/api/pos/v2/sales", input, { ...quiet, timeoutMs: SALE_TIMEOUT_MS, retry: false }));
}

/** Tamanho da página das vendas do turno (o servidor aceita 1–200). */
export const SHIFT_SALES_PAGE = 200;

export interface ShiftSalesPage { items: PosSale[]; nextCursor: string | null }

/** P-D7-d — uma página das vendas do turno; `nextCursor` (do servidor) busca a próxima. */
export async function listShiftSales(shiftId: string, cursor: string | null = null): Promise<ShiftSalesPage> {
  const query = { shiftId, limit: SHIFT_SALES_PAGE, ...(cursor ? { cursor } : {}) };
  const data = await call<{ items?: PosSale[]; nextCursor?: string | null }>(() => api.get("/api/pos/v2/sales", { query, ...quiet }));
  return { items: Array.isArray(data?.items) ? data.items : [], nextCursor: typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : null };
}

export async function getSaleCancelPreview(saleId: string): Promise<SaleCancelPreview> {
  return (await call<{ preview: SaleCancelPreview }>(() => api.get(`/api/pos/v2/sales/${enc(saleId)}/cancel-preview`, quiet))).preview;
}

export function cancelSale(saleId: string, input: { idempotencyKey: string; previewHash: string; reason: string }) {
  return call<{ sale: PosSale; replayed: boolean }>(() => api.post(`/api/pos/v2/sales/${enc(saleId)}/cancel`, input, quiet));
}

/* Comprovante */

export async function getReceipt(saleId: string): Promise<PosReceipt> {
  return (await call<{ receipt: PosReceipt }>(() => api.get(`/api/pos/v2/sales/${enc(saleId)}/receipt`, quiet))).receipt;
}

/** Registra a impressão na trilha e devolve a via (1 = primeira; 2 em diante = segunda via). O mesmo `printId` não conta de novo. */
export function registerReceiptPrint(saleId: string, input: { printId: string; paper: ReceiptPaper }): Promise<{ copy: number; replayed: boolean; receipt: PosReceipt }> {
  return call(() => api.post(`/api/pos/v2/sales/${enc(saleId)}/receipt/prints`, input, quiet));
}

/* Maquininha (TEF) */

export async function getTefConnection(): Promise<TefConnection> {
  return (await call<{ connection: TefConnection }>(() => api.get("/api/pos/v2/tef/connection", quiet))).connection;
}

export async function listTefTransactions(query: { shiftId: string; status?: CardTransactionStatus }): Promise<CardTransaction[]> {
  const data = await call<{ items?: CardTransaction[] }>(() => api.get("/api/pos/v2/tef/transactions", { query: { ...query, limit: 200 }, ...quiet }));
  return Array.isArray(data?.items) ? data.items : [];
}

/** P-D7-b — `GET /api/pos/v2/tef/shifts/:shiftId/summary` (contrato do Lote A: `{ summary }`). */
export async function getTefShiftSummary(shiftId: string): Promise<TefShiftSummary> {
  return (await call<{ summary: TefShiftSummary }>(() => api.get(`/api/pos/v2/tef/shifts/${enc(shiftId)}/summary`, quiet))).summary;
}

export async function startCardCharge(input: {
  idempotencyKey: string; terminalId: string; shiftId: string; cartRef: string; method: CardMethod; installments: number; amountCents: number;
}): Promise<CardTransaction> {
  return (await call<{ transaction: CardTransaction }>(() => api.post("/api/pos/v2/tef/transactions", input, quiet))).transaction;
}

export async function checkCardCharge(id: string): Promise<CardTransaction> {
  return (await call<{ transaction: CardTransaction }>(() => api.post(`/api/pos/v2/tef/transactions/${enc(id)}/check`, {}, quiet))).transaction;
}

/* Configurações › Caixa (P-D7-c; contrato do Lote A) */

/** As configurações e, junto, o aviso do estado sobre cartão e Pix (vazio quando não há, ou quando o servidor não o conseguiu ler). */
export async function getPosSettings(): Promise<PosSettings & { paymentNotices: PaymentNotice[] }> {
  const data = await call<{ settings: PosSettings; paymentNotices?: PaymentNotice[] }>(() => api.get("/api/pos/v2/settings", quiet));
  return { ...data.settings, paymentNotices: data.paymentNotices ?? [] };
}

export async function updatePosSettings(input: PosSettingsInput): Promise<{ settings: PosSettings; replayed: boolean }> {
  return call<{ settings: PosSettings; replayed: boolean }>(() => api.put("/api/pos/v2/settings", input, quiet));
}

/* Pendências da venda offline */

export interface OfflineSalesPage {
  items: OfflineSaleView[];
  /** Há mais vendas depois desta página (null: acabou). */
  nextCursor: string | null;
}

const OFFLINE_SALES_PAGE = 100;

async function offlineSalesPage(filter: { approval?: "pendente"; unusual?: "true" }, cursor: string | null): Promise<OfflineSalesPage> {
  const query = { ...filter, limit: OFFLINE_SALES_PAGE, ...(cursor ? { cursor } : {}) };
  const data = await call<{ items?: OfflineSaleView[]; nextCursor?: string | null }>(() => api.get("/api/pos/v2/offline-sales", { query, ...quiet }));
  return { items: Array.isArray(data?.items) ? data.items : [], nextCursor: typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : null };
}

export async function listOfflineSales(cursor: string | null = null): Promise<OfflineSalesPage> {
  return offlineSalesPage({}, cursor);
}

/** Vendas abaixo da alçada à espera de aprovação (só para quem pode aprovar vendas). */
export async function listOfflineApprovals(cursor: string | null = null): Promise<OfflineSalesPage> {
  return offlineSalesPage({ approval: "pendente" }, cursor);
}

/** SEG-13: vendas sem internet fora do normal dos últimos 7 dias (só para quem pode aprovar vendas). */
export async function listOfflineUnusual(cursor: string | null = null): Promise<OfflineSalesPage> {
  return offlineSalesPage({ unusual: "true" }, cursor);
}

export async function approveOfflineSale(id: string): Promise<OfflineSaleView> {
  return (await call<{ offlineSale: OfflineSaleView }>(() => api.post(`/api/pos/v2/offline-sales/${enc(id)}/approve`, {}, quiet))).offlineSale;
}

export async function contestOfflineSale(id: string, reason: string): Promise<OfflineSaleView> {
  return (await call<{ offlineSale: OfflineSaleView }>(() => api.post(`/api/pos/v2/offline-sales/${enc(id)}/contest`, { reason }, quiet))).offlineSale;
}

export async function getOfflineResolvePreview(id: string): Promise<OfflineResolvePreview> {
  return (await call<{ preview: OfflineResolvePreview }>(() => api.get(`/api/pos/v2/offline-sales/${enc(id)}/resolve-preview`, quiet))).preview;
}

export async function stockNow(id: string, previewHash: string): Promise<OfflineSaleView> {
  return (await call<{ offlineSale: OfflineSaleView }>(() => api.post(`/api/pos/v2/offline-sales/${enc(id)}/stock-now`, { previewHash }, quiet))).offlineSale;
}

export async function reverseOfflineSale(id: string, input: { previewHash: string; reason: string }): Promise<OfflineSaleView> {
  return (await call<{ offlineSale: OfflineSaleView }>(() => api.post(`/api/pos/v2/offline-sales/${enc(id)}/reverse`, input, quiet))).offlineSale;
}
