/**
 * F5-F1 — cliente das compras (`/api/purchases/*`, F5-C1…C5): pedidos, alçada, cotações, recebimentos, entrada por XML e
 * devolução.
 *
 * Só HTTP: quem decide o total, o custo, o saldo, a alçada e o que a pessoa pode fazer é o servidor. Dinheiro em centavos
 * inteiros (`*Cents`), quantidade em milésimos inteiros (`*QtyMilli`), fator de conversão ×10⁴ (`conversionFactor4`), datas
 * `AAAA-MM-DD`. Campos de custo podem faltar para quem não vê custo (R-F5-08): por isso são opcionais. As telas não chamam
 * `api` direto: usam os hooks de `hooks.ts`.
 */
import type { ReceivedNote } from "@/features/fiscal/received/api";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { formatCents } from "./format";

/* ------------------------------------------------------------------------------------------------
 * Tipos (espelham as respostas do servidor)
 * ---------------------------------------------------------------------------------------------- */

export const ORDER_STATUSES = ["rascunho", "aguardando_aprovacao", "aprovado", "parcialmente_recebido", "recebido", "cancelado"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface PaymentInstallmentTerm { days: number; percentPpm: number }
export interface PaymentTerms { installments: PaymentInstallmentTerm[] }

export interface OrderLine {
  id: string;
  lineNo: number;
  productId: string;
  description: string;
  qtyMilli: number;
  purchaseUnit: string;
  /** Unidade de compra → unidade do estoque (×10⁴; "CX com 12" = 120000). */
  conversionFactor4: number;
  unitPriceCents: number;
  discountCents: number;
  ipiCents: number;
  icmsStCents: number;
  /** Calculado pelo servidor. */
  lineTotalCents: number;
  receivedQtyMilli: number;
}

export interface PurchaseOrder {
  id: string;
  number: string;
  supplierPartyId: string;
  businessUnitId: string | null;
  locationId: string;
  status: OrderStatus;
  expectedOn: string | null;
  paymentTerms: PaymentTerms;
  goodsCents: number;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
  totalCents: number;
  lines: OrderLine[];
  quotationId: string | null;
  notes: string | null;
  version: number;
  createdBy: string;
  /** Nome de quem criou (contrato da auditoria O7, Lote A; nunca o e-mail). Pode faltar: a tela não mostra o id no lugar. */
  createdByName?: string | null;
  createdAt: string;
  updatedAt: string;
  submittedBy: string | null;
  submittedAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
}

export interface OrderListParams {
  status?: OrderStatus;
  supplierPartyId?: string;
  limit?: number;
  offset?: number;
}

export interface OrderListPage {
  items: PurchaseOrder[];
  total: number;
  /** Quantos pedidos em cada situação, no recorte que a pessoa vê (sem o filtro de situação). */
  counters: Record<OrderStatus, number>;
  /** O perfil vê só os seus. */
  partial: boolean;
}

export interface ApprovalRule {
  id: string;
  minTotalCents: number;
  requireDifferentApprover: boolean;
  active: boolean;
  version: number;
}

export interface OrderPreview {
  order: PurchaseOrder;
  /** Nome de quem criou o pedido (contrato da auditoria O7, Lote A). */
  createdByName?: string | null;
  previewHash: string;
  approvalRule: ApprovalRule | null;
  differentApproverRequired: boolean;
  canApprove: boolean;
}

export interface OrderEvent {
  id: string;
  orderId: string;
  kind: "criado" | "alterado" | "enviado" | "aprovado" | "recusado" | "cancelado" | "recebimento" | "devolucao";
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus | null;
  details: Record<string, unknown>;
  occurredAt: string;
  createdBy: string;
}

export interface OrderLineBody {
  productId: string;
  description?: string;
  qtyMilli: number;
  purchaseUnit?: string;
  conversionFactor4?: number;
  unitPriceCents: number;
  discountCents?: number;
  ipiCents?: number;
  icmsStCents?: number;
}

export interface OrderBody {
  supplierPartyId: string;
  locationId: string;
  expectedOn?: string | null;
  /** Parcelas (dias e percentual em ppm); o servidor confere que somam 100% e calcula os valores. */
  paymentTerms?: PaymentTerms;
  freightCents?: number;
  insuranceCents?: number;
  otherCents?: number;
  discountCents?: number;
  notes?: string | null;
  lines: OrderLineBody[];
}

export interface OrderCreateBody extends OrderBody {
  idempotencyKey: string;
}

export interface OrderPatchBody extends Partial<OrderBody> {
  expectedVersion: number;
}

/* Cotações */

export type QuotationStatus = "aberta" | "concluida" | "cancelada";

export interface Quotation {
  id: string;
  status: QuotationStatus;
  dueOn: string;
  notes: string | null;
  items: Array<{ lineNo: number; productId: string; qtyMilli: number }>;
  suppliers: Array<{ supplierPartyId: string; terms: string | null; respondedAt: string | null }>;
  proposals: Array<{ supplierPartyId: string; productId: string; unitPriceCents: number; leadTimeDays: number | null }>;
  version: number;
  createdBy: string;
  createdAt: string;
  closedAt: string | null;
  cancelReason: string | null;
}

export interface QuotationListPage { items: Quotation[]; total: number; partial: boolean }

export interface QuotationComparison {
  quotationId: string;
  items: Array<{
    productId: string;
    qtyMilli: number;
    offers: Array<{ supplierPartyId: string; unitPriceCents: number; totalCents: number; leadTimeDays: number | null }>;
    /** Menor preço decidido pelo servidor (empate: menor prazo). */
    bestSupplierPartyId: string | null;
  }>;
  suppliers: Array<{ supplierPartyId: string; quotedItems: number; totalCents: number; maxLeadTimeDays: number | null; terms: string | null }>;
}

export interface QuotationCreateBody {
  idempotencyKey: string;
  items: Array<{ productId: string; qtyMilli: number }>;
  supplierPartyIds: string[];
  dueOn: string;
  notes?: string | null;
}

export interface ProposalBody {
  supplierPartyId: string;
  lines: Array<{ productId: string; unitPriceCents: number; leadTimeDays: number | null }>;
  terms: string | null;
}

export interface QuotationChooseBody {
  idempotencyKey: string;
  locationId: string;
  choice: Array<{ productId: string; supplierPartyId: string }>;
}

/* Recebimentos */

export type ReceiptStatus = "rascunho" | "em_conferencia" | "confirmado" | "cancelado";
export type DivergenceKind = "quantidade_a_mais" | "quantidade_a_menos" | "preco_diferente" | "item_nao_pedido";

export interface Divergence {
  id: string;
  kind: DivergenceKind;
  lineId: string;
  /** Quantidade em texto de máquina ("10.000") ou centavos em texto ("1200"), conforme o tipo. */
  expected: string;
  received: string;
  blocking: boolean;
  acceptedAt?: string | null;
  acceptedBy?: string | null;
}

export interface ReceiptLot { code: string; expiresOn?: string; manufacturedOn?: string }

export interface ReceiptLine {
  id: string;
  lineNo: number;
  orderLineId: string | null;
  productId: string;
  qtyMilli: number;
  purchaseUnit: string;
  conversionFactor4: number;
  stockQtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  ipiCents: number;
  icmsStCents: number;
  productCents?: number;
  costCents?: number;
  lot: ReceiptLot | null;
  stockMovementId: string | null;
  /** Recebimento feito à mão com os dados da nota de papel: o imposto do item e o crédito que o servidor abateu do custo. */
  invoiceTax?: ReceiptInvoice & { icmsCents: number; pisCofinsTaxed: boolean; ownUse: boolean; credits: { icmsCents: number; pisCents: number; cofinsCents: number } };
}

export type ReceiptInvoiceSupplier = "normal" | "simples" | "mei";
export interface ReceiptInvoice { issuedOn: string; supplierRegime: ReceiptInvoiceSupplier }

/**
 * FIX-F6-RISCO b: o valor cobrado no recebimento feito à mão de 2027 em diante (CBS e IBS por fora do preço). O servidor decide quando
 * vale: ausente = não se aplica. `chargedCents` ausente num "informado" = o perfil não vê custo.
 */
export type ReceiptChargedAmount = { status: "nao_informado"; message?: string } | { status: "informado"; chargedCents?: number };

export interface Receipt {
  id: string;
  /** Só na lista "sem nota" (`withoutNote`). */
  chargedAmount?: ReceiptChargedAmount;
  purchaseOrderId: string | null;
  supplierPartyId: string;
  locationId: string;
  status: ReceiptStatus;
  source: "manual" | "xml";
  header: { freightCents: number; insuranceCents: number; otherCents: number; discountCents: number };
  goodsCents?: number;
  totalCostCents?: number;
  lines: ReceiptLine[];
  divergences: Divergence[];
  receivedFiscalDocumentId: string | null;
  payableDocumentId: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  confirmedAt: string | null;
  cancelReason: string | null;
}

export interface ReceiptListPage { items: Receipt[]; total: number; partial: boolean }

export interface ReceiptLineBody {
  orderLineId: string | null;
  productId: string;
  qtyMilli: number;
  purchaseUnit: string;
  conversionFactor4: number;
  unitPriceCents: number;
  discountCents: number;
  ipiCents: number;
  icmsStCents: number;
  lot?: ReceiptLot;
  invoiceTax?: { icmsCents: number; pisCofinsTaxed: boolean; ownUse: boolean };
}

export interface ReceiptLinesBody {
  /** Os dados da nota de papel; com eles, todo item leva `invoiceTax`. */
  invoice?: ReceiptInvoice;
  expectedVersion: number;
  header?: { freightCents: number; insuranceCents: number; otherCents: number; discountCents: number };
  lines: ReceiptLineBody[];
}

export interface ReceiptStockEffect {
  lineId: string;
  productId: string;
  /** Quantidade que entra no estoque (já convertida). */
  qtyMilli: number;
  valueCents?: number;
  /** Custo médio da empresa depois da entrada, ESTIMADO na posição de agora ("11.0000"); o real vem na confirmação. */
  estimatedAverageCost?: string;
  /** FIX-O14A (R3-M-02): o produto está em contagem cega e o seu perfil não aprova inventário — o servidor omitiu o custo médio estimado. */
  blindCount?: true;
}

/**
 * FIX-O14A (R3-B-01): nota do mesmo fornecedor que JÁ entrou no estoque pela entrada por XML ANTES de este recebimento manual ser
 * aberto. Só aviso (o servidor não recusa): confirmar pode dar a mesma mercadoria e a mesma conta duas vezes. `receiptId` ausente:
 * o recebimento da nota está fora do que o seu perfil vê.
 */
export interface EnteredNoteBefore {
  id: string;
  accessKey: string;
  issuedAt: string | null;
  enteredBy: "entrada_xml";
  receiptId?: string | null;
  purchaseOrderId?: string | null;
  totalCents?: number;
}

export interface ReceiptPreview {
  receipt: Receipt;
  stockEffects: ReceiptStockEffect[];
  previewHash: string;
  costVisible: boolean;
  pendingDivergenceIds: string[];
  canAcceptDivergences: boolean;
  /** FIX-F6-RISCO b: falta o valor cobrado (a mensagem é do servidor). */
  chargedAmount?: ReceiptChargedAmount;
  /** O crédito de imposto do recebimento feito à mão (a mensagem é do servidor). Ausente = a empresa não tem crédito ou o perfil não vê custo. */
  acquisitionCredit?: { status: "calculado" | "nao_informado" | "sem_credito"; message: string;
    /** A nota emitida antes deste dia pede a situação do PIS e da Cofins de cada item; ausente = não perguntar. */
    asksPisCofinsBefore?: string; items?: Array<{ lineId: string; message: string }> };
  /** FIX-O14A (R3-M-02): alguma linha veio sem o custo médio estimado por contagem cega. */
  blindCountActive?: true;
  /** FIX-O14A (R3-B-01): aviso do servidor, fora do hash. Ausente em servidor antigo ou quando não se aplica. */
  enteredNotesBefore?: EnteredNoteBefore[];
  /** Notas do aviso cujo recebimento/pedido está fora do que o seu perfil vê. */
  hiddenEnteredNotesBefore?: number;
}

export interface ConfirmedMovement {
  lineId: string;
  movementId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  valueCents?: number;
  /** Custo médio REAL depois da entrada (null na repetição). */
  averageUnitCost?: string | null;
  /** FIX-O14A: produto em contagem cega — o servidor omitiu a posição e o custo médio da empresa. */
  blindCount?: true;
}

export interface ReceiptConfirmResult {
  receipt: Receipt;
  movements: ConfirmedMovement[];
  orderStatus: string | null;
  replayed: boolean;
  chargedAmount?: ReceiptChargedAmount;
}

/* Entrada por XML */

export type MatchReason = "vinculo_salvo" | "gtin" | "codigo_fornecedor" | "pedido" | "nenhum";

export interface XmlChoice {
  xmlItem: number;
  productId: string;
  orderLineId?: string | null;
  conversionFactor4: number;
  saveLink?: boolean;
  newLot?: ReceiptLot;
  /** A compra do item é para uso da empresa: nenhum crédito de imposto sai do custo. */
  ownUse?: boolean;
}

export interface XmlEntryInput {
  receivedDocumentId: string;
  locationId: string;
  purchaseOrderId?: string | null;
  choices?: XmlChoice[];
}

export interface XmlPreviewLine {
  xmlItem: number;
  lotIndex: number;
  lineId: string;
  supplierCode: string;
  gtin: string | null;
  name: string;
  commercialUnit: string;
  purchaseUnit: string;
  qtyMilli: number;
  suggestion: { productId: string | null; orderLineId: string | null; conversionFactor4: number; reason: MatchReason };
  chosen: { productId: string | null; orderLineId: string | null; conversionFactor4: number };
  qtyStockMilli: number;
  lot: ReceiptLot | null;
  lotMissing: boolean;
  costCents?: number;
  estimatedAverageCost?: string;
  /** O crédito de imposto que já saiu do custo do item, só para quem vê custo. */
  recoverableCredits?: { totalCents: number };
  /** O item ficou sem um crédito que a compra comum daria (a mensagem é do servidor). */
  creditNote?: { reason: string; message: string };
  /** FIX-O14A (R3-M-02): produto em contagem cega — sem o custo médio estimado. */
  blindCount?: true;
}

/** FIX-CUSTO-2027: um ponto de imposto da nota de 2027 em diante; `blocking` = a pessoa precisa marcar como conferido. */
export interface XmlReformReview {
  id: string;
  code: string;
  blocking: boolean;
  xmlItem: number | null;
  message: string;
  expectedCents?: number;
  foundCents?: number;
}

/** FIX-CUSTO-2027: CBS, IBS e Imposto Seletivo da nota de 2027 em diante, como o servidor os tratou. Valores só para quem vê custo. */
export interface XmlReformPreview {
  treatment: "credito_a_confirmar" | "soma_ao_custo";
  message: string;
  amountDue?: { cents: number; source: "vnftot" | "calculado" };
  totals?: { cbsCents: number; ibsCents: number; monophasicCents: number; selectiveCents: number; addedToCostCents: number; creditToConfirmCents: number };
  reviews: XmlReformReview[];
  pendingReviewIds: string[];
}

export interface XmlEntryPreview {
  document: { id: string; accessKey: string; emitterCnpj: string; emitterName: string | null; environment: string };
  supplier: { partyId: string; name: string };
  purchaseOrderId: string | null;
  locationId: string;
  receiptId: string;
  lines: XmlPreviewLine[];
  totals?: { goodsCents: number; totalCostCents: number };
  /** Ausente na nota de 2026. */
  reform?: XmlReformPreview;
  unmatchedItems: number[];
  divergences: Divergence[];
  pendingDivergenceIds: string[];
  canAcceptDivergences: boolean;
  payable: { existingDocumentId: string | null; willCreate: boolean };
  costVisible: boolean;
  readyToConfirm: boolean;
  previewHash: string;
  /**
   * JUNCAO-O13 (aviso do servidor, fora do hash): recebimentos manuais ainda abertos (sem nota) do fornecedor desta nota. Se a nota
   * entrar agora, o confirm deles recusa (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED). Ausente em servidor antigo: nenhum aviso.
   */
  manualReceiptsInReview?: ManualReceiptInReview[];
  hiddenManualReceiptsInReview?: number;
  /** FIX-O14A (R3-M-02): alguma linha veio sem o custo médio estimado por contagem cega. */
  blindCountActive?: true;
}

export interface ManualReceiptInReview { id: string; status: "rascunho" | "em_conferencia"; openedAt: string; purchaseOrderId: string | null }

export interface XmlEntryConfirmBody extends XmlEntryInput {
  previewHash: string;
  idempotencyKey: string;
  acceptedDivergenceIds?: string[];
  /** FIX-CUSTO-2027: os pontos de imposto que a pessoa marcou como conferidos. */
  acceptedReviewIds?: string[];
}

export interface XmlEntryConfirmResult {
  receiptId: string;
  payableDocumentId: string | null;
  replayed: boolean;
  receipt: Receipt;
  orderStatus: string | null;
  movements: ConfirmedMovement[];
}

export interface XmlEntryStatus {
  receivedDocumentId: string;
  accessKey: string;
  entered: boolean;
  enteredBy: "entrada_xml" | "importacao_produtos" | "vinculo_recebimento" | null;
  receiptId: string | null;
  enterable: { ok: true } | { ok: false; code: string };
}

/* Devolução */

export interface ReturnLineBody { receiptLineId: string; qtyMilli: number }

export interface ReturnPreviewLine {
  receiptLineId: string;
  productId: string;
  lotId: string | null;
  receivedQtyMilli: number;
  alreadyReturnedQtyMilli: number;
  qtyMilli: number;
  /** FIX-O14A (R3-M-01): ausentes quando o produto está em contagem cega no depósito e o seu perfil não aprova inventário. */
  availableQtyMilli?: number;
  insufficientStock?: boolean;
  /** FIX-O14A: a linha veio sem o disponível e/ou sem os estimados por contagem cega. */
  blindCount?: true;
  entryValueCents?: number;
  desiredValueCents?: number;
  estimatedValueCents?: number;
  estimatedCostDifferenceCents?: number;
}

export interface FiscalNotePending { status: string; available: false; message: string }

export interface ReturnPreview {
  receiptId: string;
  supplierPartyId: string;
  lines: ReturnPreviewLine[];
  previewHash: string;
  costVisible: boolean;
  estimatedValueCents?: number;
  estimatedCostDifferenceCents?: number;
  finance: { payableDocumentId: string | null; financeWired: boolean; estimatedAbatementCents?: number; estimatedSupplierCreditCents?: number;
    /** FIX-REV-B M2: a conta não fecha com a devolução; o texto (valor e o que fazer) vem pronto do servidor. */
    notices?: Array<{ kind: string; cents?: number; message: string }> };
  fiscalNote: FiscalNotePending;
  /** FIX-O14A (R3-M-01): alguma linha veio sem número por contagem cega (os totais estimados saem junto). */
  blindCountActive?: true;
}

export interface PurchaseReturn {
  id: string;
  receiptId: string;
  supplierPartyId: string;
  status: "registrando" | "confirmada";
  reason: string | null;
  valueCents?: number;
  costDifferenceCents?: number;
  payableDocumentId: string | null;
  financeOutcome: "abatimento" | "credito_fornecedor" | "misto" | "sem_valor" | "sem_financeiro" | null;
  abatedCents?: number;
  supplierCreditCents?: number;
  lines: Array<{ id: string; lineNo: number; receiptLineId: string; productId: string; qtyMilli: number; valueCents?: number; blindCount?: true }>;
  createdAt: string;
  confirmedAt: string | null;
  /**
   * FIX-O15B (R4-B-02): produto da devolução em contagem cega e o perfil não aprova inventário — o servidor omite o valor (ele
   * é limitado ao valor em estoque da empresa) da linha e os valores do cabeçalho. A tela diz que estão ocultos.
   */
  blindCount?: true;
}

export interface ReturnListPage { items: PurchaseReturn[]; total: number; partial: boolean }

export interface ReturnConfirmBody {
  receiptId: string;
  lines: ReturnLineBody[];
  reason?: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface ReturnConfirmResult { purchaseReturn: PurchaseReturn; replayed: boolean; fiscalNote: FiscalNotePending }

/**
 * Depósito que a compra pode usar (`GET /api/purchases/locations`, contrato da auditoria O7, Lote A): decisão
 * `purchases.view`, da empresa e da unidade da pessoa, sem saldo nem custo. Quem só compra escolhe o depósito sem ver o estoque.
 */
export interface PurchaseLocation { id: string; name: string; code: string; businessUnitId?: string | null; active?: boolean }

/** Página de notas recebidas aptas a dar entrada (`model=nfe`, autorizada, sem entrada; contrato da auditoria O7, Lote A). */
export interface EnterableNotesPage { items: ReceivedNote[]; total: number }

export interface ApprovalRuleBody {
  minTotalCents: number;
  requireDifferentApprover: boolean;
  active: boolean;
  /** Versão que a pessoa viu (0 quando ainda não há alçada). */
  expectedVersion: number;
}

/* ------------------------------------------------------------------------------------------------
 * Chamadas
 * ---------------------------------------------------------------------------------------------- */

const enc = encodeURIComponent;
/** Tamanho da página das listas de Compras (o servidor devolve o `total` para o paginador). */
export const PAGE_SIZE = 50;

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const quiet = { skipGlobalErrorHandler: true } as const;
const keyed = (idempotencyKey: string) => ({ idempotencyKey, skipGlobalErrorHandler: true }) as const;

const EMPTY_COUNTERS: Record<OrderStatus, number> = {
  rascunho: 0, aguardando_aprovacao: 0, aprovado: 0, parcialmente_recebido: 0, recebido: 0, cancelado: 0,
};

function pageQuery(params: { limit?: number; offset?: number }): Record<string, number> {
  return { limit: params.limit ?? PAGE_SIZE, offset: params.offset ?? 0 };
}

export async function listOrders(params: OrderListParams = {}): Promise<OrderListPage> {
  const query: Record<string, string | number> = pageQuery(params);
  if (params.status) query.status = params.status;
  if (params.supplierPartyId) query.supplierPartyId = params.supplierPartyId;
  const data = unwrap<Partial<OrderListPage>>(await api.get("/api/purchases/orders", { query, ...quiet }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    counters: { ...EMPTY_COUNTERS, ...(data?.counters ?? {}) },
    partial: data?.partial === true,
  };
}

export async function getOrder(id: string): Promise<PurchaseOrder> {
  return unwrap<{ order: PurchaseOrder }>(await api.get(`/api/purchases/orders/${enc(id)}`, quiet)).order;
}

export async function createOrder(body: OrderCreateBody): Promise<{ order: PurchaseOrder; replayed: boolean }> {
  return unwrap(await api.post("/api/purchases/orders", body, keyed(body.idempotencyKey)));
}

export async function updateOrder(id: string, body: OrderPatchBody): Promise<PurchaseOrder> {
  return unwrap<{ order: PurchaseOrder }>(await api.patch(`/api/purchases/orders/${enc(id)}`, body, quiet)).order;
}

export async function submitOrder(id: string): Promise<{ order: PurchaseOrder; approvalRequired: boolean; differentApproverRequired: boolean }> {
  return unwrap(await api.post(`/api/purchases/orders/${enc(id)}/submit`, {}, quiet));
}

export async function getOrderPreview(id: string): Promise<OrderPreview> {
  return unwrap<OrderPreview>(await api.get(`/api/purchases/orders/${enc(id)}/preview`, quiet));
}

export async function approveOrder(id: string, input: { previewHash: string; idempotencyKey: string }): Promise<{ order: PurchaseOrder; replayed: boolean }> {
  return unwrap(await api.post(`/api/purchases/orders/${enc(id)}/approve`, input, keyed(input.idempotencyKey)));
}

export async function rejectOrder(id: string, reason: string): Promise<PurchaseOrder> {
  return unwrap<{ order: PurchaseOrder }>(await api.post(`/api/purchases/orders/${enc(id)}/reject`, { reason }, quiet)).order;
}

export async function cancelOrder(id: string, reason: string): Promise<PurchaseOrder> {
  return unwrap<{ order: PurchaseOrder }>(await api.post(`/api/purchases/orders/${enc(id)}/cancel`, { reason }, quiet)).order;
}

export async function getOrderTimeline(id: string): Promise<OrderEvent[]> {
  const data = unwrap<{ events?: OrderEvent[] }>(await api.get(`/api/purchases/orders/${enc(id)}/timeline`, quiet));
  return Array.isArray(data?.events) ? data.events : [];
}

export async function getApprovalRule(): Promise<ApprovalRule | null> {
  return unwrap<{ rule: ApprovalRule | null }>(await api.get("/api/purchases/approval-rule", quiet))?.rule ?? null;
}

/** Configura a alçada (`PUT`, decisão `settings.edit`, empresa inteira; versão otimista). */
export async function saveApprovalRule(body: ApprovalRuleBody): Promise<ApprovalRule> {
  return unwrap<{ rule: ApprovalRule }>(await api.put("/api/purchases/approval-rule", body, quiet)).rule;
}

export async function listQuotations(params: { status?: QuotationStatus; limit?: number; offset?: number } = {}): Promise<QuotationListPage> {
  const query: Record<string, string | number> = pageQuery(params);
  if (params.status) query.status = params.status;
  const data = unwrap<Partial<QuotationListPage>>(await api.get("/api/purchases/quotations", { query, ...quiet }));
  return { items: Array.isArray(data?.items) ? data.items : [], total: typeof data?.total === "number" ? data.total : 0, partial: data?.partial === true };
}

export async function getQuotation(id: string): Promise<Quotation> {
  return unwrap<{ quotation: Quotation }>(await api.get(`/api/purchases/quotations/${enc(id)}`, quiet)).quotation;
}

export async function createQuotation(body: QuotationCreateBody): Promise<{ quotation: Quotation; replayed: boolean }> {
  return unwrap(await api.post("/api/purchases/quotations", body, keyed(body.idempotencyKey)));
}

export async function recordProposal(id: string, body: ProposalBody): Promise<Quotation> {
  return unwrap<{ quotation: Quotation }>(await api.post(`/api/purchases/quotations/${enc(id)}/proposals`, body, quiet)).quotation;
}

export async function getQuotationComparison(id: string): Promise<QuotationComparison> {
  return unwrap<{ comparison: QuotationComparison }>(await api.get(`/api/purchases/quotations/${enc(id)}/comparison`, quiet)).comparison;
}

export async function chooseQuotation(id: string, body: QuotationChooseBody): Promise<{ orders: PurchaseOrder[]; replayed: boolean }> {
  return unwrap(await api.post(`/api/purchases/quotations/${enc(id)}/choose`, body, keyed(body.idempotencyKey)));
}

export async function cancelQuotation(id: string, reason: string): Promise<Quotation> {
  return unwrap<{ quotation: Quotation }>(await api.post(`/api/purchases/quotations/${enc(id)}/cancel`, { reason }, quiet)).quotation;
}

export async function listReceipts(params: { status?: ReceiptStatus; purchaseOrderId?: string; withoutNote?: boolean; limit?: number; offset?: number } = {}): Promise<ReceiptListPage> {
  const query: Record<string, string | number> = pageQuery(params);
  if (params.status) query.status = params.status;
  if (params.purchaseOrderId) query.purchaseOrderId = params.purchaseOrderId;
  if (params.withoutNote) query.withoutNote = "true";
  const data = unwrap<Partial<ReceiptListPage>>(await api.get("/api/purchases/receipts", { query, ...quiet }));
  return { items: Array.isArray(data?.items) ? data.items : [], total: typeof data?.total === "number" ? data.total : 0, partial: data?.partial === true };
}

export async function startReceipt(body: { idempotencyKey: string; purchaseOrderId: string | null; supplierPartyId: string; locationId: string }): Promise<{ receipt: Receipt; replayed: boolean }> {
  return unwrap(await api.post("/api/purchases/receipts", body, keyed(body.idempotencyKey)));
}

export async function getReceipt(id: string): Promise<Receipt> {
  return unwrap<{ receipt: Receipt }>(await api.get(`/api/purchases/receipts/${enc(id)}`, quiet)).receipt;
}

export async function saveReceiptLines(id: string, body: ReceiptLinesBody): Promise<Receipt> {
  return unwrap<{ receipt: Receipt }>(await api.put(`/api/purchases/receipts/${enc(id)}/lines`, body, quiet)).receipt;
}

export async function getReceiptPreview(id: string): Promise<ReceiptPreview> {
  return unwrap<ReceiptPreview>(await api.get(`/api/purchases/receipts/${enc(id)}/preview`, quiet));
}

export async function confirmReceipt(id: string, body: { previewHash: string; idempotencyKey: string; acceptedDivergenceIds: string[]; chargedCents?: number }): Promise<ReceiptConfirmResult> {
  return unwrap(await api.post(`/api/purchases/receipts/${enc(id)}/confirm`, body, keyed(body.idempotencyKey)));
}

export async function cancelReceipt(id: string, reason: string): Promise<Receipt> {
  return unwrap<{ receipt: Receipt }>(await api.post(`/api/purchases/receipts/${enc(id)}/cancel`, { reason }, quiet)).receipt;
}

export async function getXmlEntryStatus(receivedDocumentId: string): Promise<XmlEntryStatus> {
  return unwrap<{ status: XmlEntryStatus }>(await api.get(`/api/purchases/xml-entries/${enc(receivedDocumentId)}`, quiet)).status;
}

export async function previewXmlEntry(input: XmlEntryInput): Promise<XmlEntryPreview> {
  return unwrap<{ preview: XmlEntryPreview }>(await api.post("/api/purchases/xml-entries/preview", input, quiet)).preview;
}

export async function confirmXmlEntry(body: XmlEntryConfirmBody): Promise<XmlEntryConfirmResult> {
  return unwrap(await api.post("/api/purchases/xml-entries", body, keyed(body.idempotencyKey)));
}

/**
 * FIX-O10B (M-03): liga a nota recebida ao recebimento manual (sem nova entrada no estoque e sem outra conta).
 * FIX-O11A (caminho inverso): com `confirm`, o recebimento ainda em conferência é confirmado e ligado à nota numa operação só
 * (a nota que já virou conta pela F4 empresta a conta dela: nenhuma segunda conta).
 */
export async function linkReceiptNote(body: { receiptId: string; receivedDocumentId: string; idempotencyKey: string; confirm?: { previewHash: string; acceptedDivergenceIds: string[] } }): Promise<{ receivedDocumentId: string; payableDocumentId: string | null; replayed: boolean; confirmed?: boolean }> {
  return unwrap(await api.post("/api/purchases/receipt-note-links", body, keyed(body.idempotencyKey)));
}

/** FIX-O10B (M-03): a nota é de OUTRA compra (não é destes recebimentos manuais em aberto). Só quem aprova compras. */
export async function dismissReceiptNote(body: { receivedDocumentId: string; receiptIds: string[]; reason: string }): Promise<{ receivedDocumentId: string; dismissedReceiptIds: string[]; remainingOpenReceiptIds: string[] }> {
  return unwrap(await api.post("/api/purchases/receipt-note-dismissals", body, quiet));
}

export async function listReturns(params: { receiptId?: string; limit?: number; offset?: number } = {}): Promise<ReturnListPage> {
  const query: Record<string, string | number> = pageQuery(params);
  if (params.receiptId) query.receiptId = params.receiptId;
  const data = unwrap<Partial<ReturnListPage>>(await api.get("/api/purchases/returns", { query, ...quiet }));
  return { items: Array.isArray(data?.items) ? data.items : [], total: typeof data?.total === "number" ? data.total : 0, partial: data?.partial === true };
}

export async function getReturn(id: string): Promise<PurchaseReturn> {
  return unwrap<{ purchaseReturn: PurchaseReturn }>(await api.get(`/api/purchases/returns/${enc(id)}`, quiet)).purchaseReturn;
}

export async function previewReturn(body: { receiptId: string; lines: ReturnLineBody[] }): Promise<ReturnPreview> {
  return unwrap<ReturnPreview>(await api.post("/api/purchases/returns/preview", body, quiet));
}

export async function confirmReturn(body: ReturnConfirmBody): Promise<ReturnConfirmResult> {
  return unwrap(await api.post("/api/purchases/returns", body, keyed(body.idempotencyKey)));
}

export async function listLocations(): Promise<PurchaseLocation[]> {
  const data = unwrap<{ items?: PurchaseLocation[] }>(await api.get("/api/purchases/locations", quiet));
  return (Array.isArray(data?.items) ? data.items : []).filter((location) => location.active !== false);
}

/**
 * Notas recebidas que ainda podem virar entrada: o SERVIDOR filtra (NF-e, autorizada, sem entrada) e pagina, com o `total`
 * (G-05). Antes a tela filtrava no navegador uma página fixa de 50 e escondia notas aptas.
 * Junção FIX-O9 (mesmo defeito do G-01): resposta sem a lista ou sem o `total` inteiro lança erro; nunca vira "nenhuma nota" nem zero.
 */
export async function listEnterableNotes(params: { limit?: number; offset?: number } = {}): Promise<EnterableNotesPage> {
  const query = { model: "nfe", providerStatus: "autorizada", entered: "nao", ...pageQuery(params) };
  const data = unwrap<{ items?: unknown; total?: unknown }>(await api.get("/api/fiscal/v2/received", { query, ...quiet }));
  if (!Array.isArray(data?.items)) throw new Error("Resposta do servidor sem a lista de notas para dar entrada.");
  const total = data.total;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) throw new Error("Resposta do servidor sem o total de notas para dar entrada.");
  return { items: data.items as EnterableNotesPage["items"], total };
}

/* ------------------------------------------------------------------------------------------------
 * Erros: o que a pessoa lê e o que a tela decide
 * ---------------------------------------------------------------------------------------------- */

export interface PurchaseErrorInfo {
  message: string;
  serverCode: string | null;
  httpStatus: number | null;
  forbidden: boolean;
  notFound: boolean;
  /** O pedido, o recebimento, a nota ou a devolução mudou depois da prévia: pedir a prévia de novo. */
  previewStale: boolean;
  /** Pode ter chegado ao servidor (rede ou 5xx): repetir com a MESMA chave é seguro. */
  uncertain: boolean;
  /** Divergências sem aceite que o servidor listou (`details.divergences`). */
  divergences: Array<{ id: string; kind: DivergenceKind }>;
  /** FIX-O10B: recebimentos manuais em aberto do fornecedor da nota (`details.openReceipts`) e quantos a pessoa não vê. */
  openReceipts: OpenManualReceiptInfo[];
  hiddenOpenReceipts: number;
  /** FIX-O11A: notas do fornecedor que já viraram conta pela F4 sem recebimento ligado (`details.openNotes` do confirm). */
  openNotes: OpenNotePayableInfo[];
  /** FIX-O13A: notas do fornecedor que já entraram por XML e seguram o confirm do recebimento manual (`details.enteredNotes`). */
  enteredNotes: EnteredNoteInfo[];
}

export interface OpenManualReceiptInfo { id: string; confirmedAt: string; purchaseOrderId: string | null; totalCostCents?: number }
export interface OpenNotePayableInfo { id: string; accessKey: string; issuedAt: string | null; payableDocumentId: string; totalCents?: number }
export interface EnteredNoteInfo { id: string; accessKey: string; issuedAt: string | null; receiptId: string | null; purchaseOrderId: string | null; totalCents?: number }

const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";

/** Textos curtos, em português, com a próxima ação, para os códigos que a tela sabe explicar. */
const CODE_MESSAGES: Record<string, string> = {
  PURCHASE_XML_HOMOLOGATION: "Esta nota é de homologação (teste): não vale como compra e não pode dar entrada no estoque. Peça ao fornecedor a nota de produção.",
  PURCHASE_XML_ALREADY_ENTERED: "Esta nota já deu entrada. Cada nota entra uma vez só: abra o recebimento ligado a ela.",
  PURCHASE_XML_NOT_ENTERABLE: "Esta nota não pode dar entrada (cancelada, denegada, recusada ou de outro tipo). Confira a situação dela em Notas fiscais.",
  PURCHASE_XML_UNAVAILABLE: "O XML completo desta nota ainda não está guardado. Baixe a nota em Notas fiscais › Recebidas e tente de novo.",
  PURCHASE_XML_SUPPLIER_NOT_FOUND: "O emitente desta nota não está no cadastro de fornecedores. Cadastre o fornecedor e tente de novo.",
  PURCHASE_XML_SUPPLIER_MISMATCH: "O emitente da nota é diferente do fornecedor do pedido escolhido. Escolha outro pedido ou dê entrada sem pedido.",
  PURCHASE_XML_OPEN_MANUAL_RECEIPT: "A mercadoria deste fornecedor já entrou por um recebimento feito à mão, sem nota. Ligue a nota a esse recebimento (não entra de novo no estoque nem cria outra conta) ou, se for outra compra, registre isso.",
  PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE: "A nota deste fornecedor já virou conta a pagar (pela tela de notas recebidas) e ainda não tem recebimento ligado: confirmar este recebimento criaria uma segunda conta para a mesma compra. Confirme e ligue o recebimento à nota (a mercadoria entra e a conta é a da nota) ou, se for outra compra, registre isso.",
  PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED: "A nota deste fornecedor já entrou no estoque pela entrada por XML (com a conta a pagar da nota): confirmar este recebimento daria entrada e conta em dobro. Se a mercadoria é a da nota, cancele este recebimento; se for outra compra, quem aprova compras registra isso e você confirma de novo.",
  PURCHASE_XML_ITEM_UNMATCHED: "Há item da nota sem produto. Escolha o produto de cada item antes de confirmar.",
  PURCHASE_ORDER_PREVIEW_STALE: "O pedido mudou depois que você abriu. Veja o pedido de novo antes de aprovar.",
  PURCHASE_RECEIPT_PREVIEW_STALE: "O recebimento mudou depois da prévia. Veja a prévia de novo antes de confirmar.",
  PURCHASE_XML_REVIEW_REQUIRED: "Há ponto de imposto da nota sem conferir. Volte à prévia, confira cada um e marque antes de confirmar.",
  PURCHASE_XML_PREVIEW_STALE: "A nota ou o pedido mudou depois da prévia. Veja a prévia de novo antes de confirmar.",
  PURCHASE_RETURN_PREVIEW_STALE: "O recebimento ou as devoluções dele mudaram depois da prévia. Veja a prévia de novo antes de confirmar.",
  PURCHASE_SELF_APPROVAL_FORBIDDEN: "Pela alçada da empresa, quem criou o pedido não pode aprová-lo. Peça a outra pessoa com permissão de aprovar.",
  PURCHASE_DIVERGENCE_NOT_ACCEPTED: "Há divergência sem aceite. Quem tem permissão de aprovar precisa aceitar cada uma antes de confirmar.",
  PURCHASE_RETURN_RECEIPT_NOT_FOUND: "Não encontramos este recebimento nesta empresa (ou ele está fora do que o seu perfil vê). Escolha outro recebimento.",
  PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED: "Só se devolve mercadoria de recebimento confirmado. Confirme o recebimento antes.",
  PURCHASE_RETURN_EXCEEDS_RECEIVED: "A quantidade passa do que entrou (somando devoluções anteriores). Diminua a quantidade.",
  INVENTORY_INSUFFICIENT_STOCK: "Não há estoque suficiente desta mercadoria para devolver. Confira o disponível na prévia.",
};

/** Texto para um código do servidor que a tela sabe explicar (ex.: o motivo de uma nota não poder dar entrada). */
export function purchaseCodeMessage(code: string): string | undefined {
  return CODE_MESSAGES[code];
}

function isForbiddenError(failure: ApiError): boolean {
  return failure.httpStatus === 403 || failure.code === "forbidden";
}

export function purchaseErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes."): PurchaseErrorInfo {
  const failure = ApiError.from(error);
  const serverCode = typeof failure.details?.serverCode === "string" ? failure.details.serverCode : null;
  const status = failure.httpStatus ?? null;
  const network = failure.code === "network" || failure.code === "timeout" || status === 0;
  const known = serverCode ? CODE_MESSAGES[serverCode] : undefined;
  const rawDivergences = failure.details?.divergences;
  const divergences = Array.isArray(rawDivergences)
    ? rawDivergences.filter((item): item is { id: string; kind: DivergenceKind } => !!item && typeof (item as { id?: unknown }).id === "string")
    : [];
  const rawOpen = failure.details?.openReceipts;
  const openReceipts = Array.isArray(rawOpen)
    ? rawOpen.filter((item): item is OpenManualReceiptInfo => !!item && typeof (item as { id?: unknown }).id === "string" && typeof (item as { confirmedAt?: unknown }).confirmedAt === "string")
      // JUNCAO-O11 (triagem O10, T11): total só como centavos inteiros (o servidor omite quando a pessoa não vê custo).
      .map(({ totalCostCents, ...item }): OpenManualReceiptInfo => (typeof totalCostCents === "number" && Number.isSafeInteger(totalCostCents) ? { ...item, totalCostCents } : item))
    : [];
  // FIX-F6-W6: nota de 2027: o que o fornecedor cobra, quando é outro valor que o do recebimento (ligar não muda a conta que já existe).
  const due = failure.details?.noteAmountDueCents;
  const dueNotice = typeof due === "number" && Number.isSafeInteger(due) && openReceipts.some((item) => item.totalCostCents !== undefined && item.totalCostCents !== due)
    ? ` O fornecedor cobra ${formatCents(due)} nesta nota, com CBS e IBS. Ligar não muda a conta a pagar do recebimento: se ela foi lançada por outro valor, acerte no Financeiro.` : "";
  const hidden = failure.details?.hiddenCount;
  const rawNotes = failure.details?.openNotes;
  const openNotes = Array.isArray(rawNotes)
    ? rawNotes.filter((item): item is OpenNotePayableInfo => !!item && typeof (item as { id?: unknown }).id === "string" && typeof (item as { accessKey?: unknown }).accessKey === "string")
      // FIX-O12E (T-O11-10): total só como centavos inteiros, como nos recebimentos em aberto (o item fica sem total).
      .map(({ totalCents, ...item }): OpenNotePayableInfo => (typeof totalCents === "number" && Number.isSafeInteger(totalCents) ? { ...item, totalCents } : item))
    : [];
  const rawEntered = failure.details?.enteredNotes;
  const enteredNotes = Array.isArray(rawEntered)
    ? rawEntered.filter((item): item is EnteredNoteInfo => !!item && typeof (item as { id?: unknown }).id === "string" && typeof (item as { accessKey?: unknown }).accessKey === "string")
      // Total só como centavos inteiros (o servidor omite quando a pessoa não vê custo); o resto vem do servidor, sem conta aqui.
      .map(({ totalCents, ...item }): EnteredNoteInfo => ({
        id: item.id, accessKey: item.accessKey, issuedAt: typeof item.issuedAt === "string" ? item.issuedAt : null,
        receiptId: typeof item.receiptId === "string" ? item.receiptId : null, purchaseOrderId: typeof item.purchaseOrderId === "string" ? item.purchaseOrderId : null,
        ...(typeof totalCents === "number" && Number.isSafeInteger(totalCents) ? { totalCents } : {}),
      }))
    : [];
  return {
    message: network ? NETWORK_DOWN : `${known ?? (failure.message?.trim() || fallback)}${dueNotice}`,
    serverCode,
    httpStatus: status,
    forbidden: isForbiddenError(failure),
    notFound: status === 404 || failure.code === "not_found",
    previewStale: serverCode !== null && /_PREVIEW_STALE$/u.test(serverCode),
    uncertain: network || (status !== null && status >= 500),
    divergences,
    openReceipts,
    hiddenOpenReceipts: typeof hidden === "number" && Number.isSafeInteger(hidden) && hidden > 0 ? hidden : 0,
    openNotes,
    enteredNotes,
  };
}
