import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';

/**
 * F5-C1: tipos do domínio de compras (cotações, pedidos, alçada de aprovação e histórico).
 *
 * - Dinheiro em centavos inteiros (`*Cents`, ADR-0001); quantidade em milésimos inteiros (`*QtyMilli`, ADR-0007 §2.2);
 *   fator de conversão da unidade de compra em décimos de milésimo (`conversionFactor4`: "CX com 12" = 120000).
 * - O pedido é documento vinculado (T6) para o estoque: a C2 o trava DEPOIS do recebimento (ADR-0007 §2.9). Aqui (C1)
 *   nenhuma operação mexe em estoque; cada uma trava só o próprio pedido (ou a cotação).
 * - Acesso pelo recurso `purchases` (A1): view lê; create cria cotação e pedido; edit muda rascunho, registra proposta e
 *   envia para aprovação; delete cancela; approve aprova, recusa e cancela pedido já enviado.
 */

export type PurchaseScope = { tenantId: string; companyId: string };

export const PURCHASE_ORDER_STATUSES = ['rascunho', 'aguardando_aprovacao', 'aprovado', 'parcialmente_recebido', 'recebido', 'cancelado'] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

export const PURCHASE_ORDER_EVENT_KINDS = ['criado', 'alterado', 'enviado', 'aprovado', 'recusado', 'cancelado', 'recebimento', 'devolucao'] as const;
export type PurchaseOrderEventKind = (typeof PURCHASE_ORDER_EVENT_KINDS)[number];

export const PURCHASE_QUOTATION_STATUSES = ['aberta', 'concluida', 'cancelada'] as const;
export type PurchaseQuotationStatus = (typeof PURCHASE_QUOTATION_STATUSES)[number];

/** Parcela da condição de pagamento: dias depois da data base e fatia em partes por milhão (soma = 1.000.000). */
export type PaymentInstallmentTerm = { days: number; percentPpm: number };
export type PaymentTerms = { installments: PaymentInstallmentTerm[] };

export interface PurchaseOrderLine {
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
  /** Calculado no servidor: quantidade × preço (meio-par) − desconto + IPI + ST. */
  lineTotalCents: number;
  receivedQtyMilli: number;
}

export interface PurchaseOrder {
  id: string;
  number: string;
  supplierPartyId: string;
  businessUnitId: string | null;
  locationId: string;
  status: PurchaseOrderStatus;
  expectedOn: string | null;
  paymentTerms: PaymentTerms;
  goodsCents: number;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
  totalCents: number;
  lines: PurchaseOrderLine[];
  quotationId: string | null;
  notes: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
  submittedBy: string | null;
  submittedAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  legacySource: string | null;
}

export interface PurchaseOrderEvent {
  id: string;
  orderId: string;
  kind: PurchaseOrderEventKind;
  fromStatus: PurchaseOrderStatus | null;
  toStatus: PurchaseOrderStatus | null;
  details: Record<string, unknown>;
  occurredAt: string;
  createdBy: string;
}

/** Linha como a pessoa informa (sem total: o servidor calcula). */
export interface PurchaseOrderLineInput {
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

export interface PurchaseOrderInput {
  supplierPartyId: string;
  locationId: string;
  /** Opcional: precisa ser a unidade do depósito (o depósito pertence a uma unidade, decisão 8). */
  businessUnitId?: string | null;
  expectedOn?: string | null;
  paymentTerms?: PaymentTerms;
  freightCents?: number;
  insuranceCents?: number;
  otherCents?: number;
  discountCents?: number;
  notes?: string | null;
  lines: PurchaseOrderLineInput[];
}

export type PurchaseOrderPatch = Partial<Omit<PurchaseOrderInput, 'lines'>> & { lines?: PurchaseOrderLineInput[] };

export interface ApprovalRule {
  id: string;
  /** A partir deste total (inclusive), quem aprova precisa ser outra pessoa (se `requireDifferentApprover`). */
  minTotalCents: number;
  requireDifferentApprover: boolean;
  active: boolean;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
}

export interface ApprovalRuleInput {
  minTotalCents: number;
  requireDifferentApprover: boolean;
  active: boolean;
  /** Versão que a pessoa viu (0 quando ainda não existe regra). */
  expectedVersion: number;
}

export interface QuotationItem { lineNo: number; productId: string; qtyMilli: number }
export interface QuotationSupplier { supplierPartyId: string; terms: string | null; respondedAt: string | null; respondedBy: string | null }
export interface QuotationProposalLine { supplierPartyId: string; productId: string; unitPriceCents: number; leadTimeDays: number | null }

export interface Quotation {
  id: string;
  status: PurchaseQuotationStatus;
  dueOn: string;
  notes: string | null;
  items: QuotationItem[];
  suppliers: QuotationSupplier[];
  proposals: QuotationProposalLine[];
  version: number;
  createdBy: string;
  createdAt: string;
  closedAt: string | null;
  closedBy: string | null;
  cancelReason: string | null;
}

export interface QuotationInput {
  items: Array<{ productId: string; qtyMilli: number }>;
  supplierPartyIds: string[];
  dueOn: string;
  notes?: string | null;
}

export interface QuotationComparisonItem {
  productId: string;
  qtyMilli: number;
  /** Uma oferta por fornecedor que cotou o item; total da oferta = quantidade × preço (meio-par). */
  offers: Array<{ supplierPartyId: string; unitPriceCents: number; totalCents: number; leadTimeDays: number | null }>;
  /** Menor preço (empate: menor prazo, depois o id do fornecedor); null quando ninguém cotou. */
  bestSupplierPartyId: string | null;
}

export interface QuotationComparison {
  quotationId: string;
  items: QuotationComparisonItem[];
  suppliers: Array<{ supplierPartyId: string; quotedItems: number; totalCents: number; maxLeadTimeDays: number | null; terms: string | null }>;
}

export type PurchaseAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

/**
 * Contexto da requisição: empresa, ator, perfil efetivo, unidades de negócio que a pessoa alcança e o gravador da trilha
 * preso à requisição. O plugin monta; o serviço confere de novo (defesa em profundidade) e decide a visibilidade.
 */
export interface PurchaseActorContext {
  scope: PurchaseScope;
  actorId: string;
  access: EffectiveAccess;
  /** Unidades de negócio da pessoa (vínculo). Pedido sem unidade é visível para todos da empresa. */
  businessUnitIds: readonly string[];
  audit: PurchaseAuditWriter;
}

/** Leitura não precisa da trilha. */
export type PurchaseReadContext = Omit<PurchaseActorContext, 'audit'>;
