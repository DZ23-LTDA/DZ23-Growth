import { DEFAULT_COMMISSION_TAX_BASE, DEFAULT_PRICE_TAX_MODE, isCommissionTaxBase, isPriceTaxMode } from '../../../shared/src/price-tax.js';
import {
  PAYMENT_METHODS,
  SALES_DOCUMENT_KINDS,
  SALES_INITIAL_STATUS,
  SALES_LIMITS,
  SALES_ORIGINS,
  SALES_STATUSES,
} from '../../../shared/src/sales.js';

import { SalesError } from './sales.errors.js';
import { assertEditable } from './sales-state.js';
import { assertInstallments, assertIsoDate, canonicalQuantity, computeTotals } from './sales-totals.js';

import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type {
  SalesDiscount,
  SalesDocument,
  SalesDocumentItem,
  SalesSettings,
} from '../../../shared/src/sales.js';
import type { SalesDocumentDraft, SalesDocumentPatch, SalesDocumentSummary, SalesScope, SalesSettingsPatch } from './sales.types.js';

/**
 * F2-C2: conferência e cálculo de um documento antes de gravar, iguais no Postgres e na memória.
 * Totais, rateio e parcelas saem daqui (nunca do cliente da API).
 */
export type PreparedSalesItem = Omit<SalesDocumentItem, 'id'> & { id?: string };
export type PreparedSalesDocument = Omit<SalesDocument, 'id' | 'items' | 'createdAt' | 'updatedAt'> & {
  id?: string;
  items: PreparedSalesItem[];
  legacySource?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const kinds = new Set<string>(SALES_DOCUMENT_KINDS);
const origins = new Set<string>(SALES_ORIGINS);
const methods = new Set<string>(PAYMENT_METHODS);

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function prepareSalesDocument(draft: SalesDocumentDraft): PreparedSalesDocument {
  if (!draft || typeof draft !== 'object' || !kinds.has(draft.kind)) throw invalid();
  const kind = draft.kind;
  if (!Number.isSafeInteger(draft.number) || draft.number < 1) throw invalid();
  const status = draft.status ?? SALES_INITIAL_STATUS[kind];
  if (!(SALES_STATUSES[kind] as readonly string[]).includes(status)) throw invalid();
  const origin = draft.origin ?? 'manual';
  if (!origins.has(origin)) throw invalid();
  if (draft.isDemo !== undefined && typeof draft.isDemo !== 'boolean') throw invalid();

  const issueDate = assertIsoDate(draft.issueDate);
  const validUntil = draft.validUntil === undefined ? undefined : assertIsoDate(draft.validUntil);
  if (validUntil !== undefined && validUntil < issueDate) throw new SalesError('SALES_DATE_INVALID');
  const deliveryDate = draft.deliveryDate === undefined ? undefined : assertIsoDate(draft.deliveryDate);

  if (!Array.isArray(draft.items)) throw new SalesError('SALES_ITEMS_REQUIRED');
  for (const item of draft.items) {
    if (!item || typeof item !== 'object' || !isUuid(item.itemId) || !optionalUuid(item.variantId) || !optionalUuid(item.id)) throw invalid();
    if (typeof item.description !== 'string' || item.description.trim().length === 0 || item.description.length > SALES_LIMITS.maxDescriptionLength) throw invalid();
    if (item.costCents !== undefined && (!Number.isSafeInteger(item.costCents) || item.costCents < 0)) throw new SalesError('SALES_AMOUNT_INVALID');
  }
  const discount = normalizeDiscount(draft.discount);
  if (draft.priceTaxMode !== undefined && !isPriceTaxMode(draft.priceTaxMode)) throw invalid();
  const computed = computeTotals({
    items: draft.items, discount, freightCents: draft.freightCents ?? 0, otherCostsCents: draft.otherCostsCents ?? 0, taxesOnTopCents: draft.taxesOnTopCents ?? 0,
  });
  const installments = (draft.installments ?? []).map((installment) => ({ ...installment }));
  for (const installment of installments) {
    if (!installment || typeof installment !== 'object' || !methods.has(installment.method)) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  }
  assertInstallments(computed.totals.totalCents, installments);

  for (const id of [draft.id, draft.salespersonId, draft.priceListId, draft.sourceDocumentId, draft.opportunityId, draft.contractId, draft.fiscalOperationRuleId,
    draft.serviceOrderId]) {
    if (!optionalUuid(id)) throw invalid();
  }
  if (!isUuid(draft.partyId)) throw invalid();
  if (draft.id !== undefined && draft.id === draft.sourceDocumentId) throw invalid();
  // F5-E4: a venda da OS (e só ela) guarda a OS; só venda (o banco confere o mesmo par: sales_documents_service_order_check).
  if ((origin === 'ordem_servico') !== (draft.serviceOrderId !== undefined) || (draft.serviceOrderId !== undefined && kind !== 'venda')) throw invalid();

  const items: PreparedSalesItem[] = draft.items.map((item, index) => defined<PreparedSalesItem>({
    id: item.id?.toLowerCase(),
    itemId: item.itemId.toLowerCase(),
    variantId: item.variantId?.toLowerCase(),
    description: item.description.trim(),
    quantity: canonicalQuantity(item.quantity),
    unitPriceCents: item.unitPriceCents,
    discountCents: computed.items[index]!.discountCents > 0 ? computed.items[index]!.discountCents : undefined,
    costCents: item.costCents,
    lineTotalCents: computed.items[index]!.lineTotalCents,
    allocatedDiscountCents: computed.items[index]!.allocatedDiscountCents,
  }));

  return defined<PreparedSalesDocument>({
    id: draft.id?.toLowerCase(),
    kind,
    number: draft.number,
    status,
    partyId: draft.partyId.toLowerCase(),
    salespersonId: draft.salespersonId?.toLowerCase(),
    priceListId: draft.priceListId?.toLowerCase(),
    issueDate,
    validUntil,
    deliveryDate,
    financeCategoryId: reference(draft.financeCategoryId),
    costCenterId: reference(draft.costCenterId),
    bankAccountId: reference(draft.bankAccountId),
    items,
    discount,
    freightCents: computed.totals.freightCents,
    otherCostsCents: computed.totals.otherCostsCents,
    totals: computed.totals,
    installments: installments.map((installment) => ({
      number: installment.number, dueDate: installment.dueDate, amountCents: installment.amountCents, method: installment.method,
    })),
    notes: text(draft.notes, SALES_LIMITS.maxNotesLength),
    internalNotes: text(draft.internalNotes, SALES_LIMITS.maxNotesLength),
    fiscalNotes: text(draft.fiscalNotes, SALES_LIMITS.maxNotesLength),
    fiscalOperationNature: text(draft.fiscalOperationNature, SALES_LIMITS.maxReferenceLength),
    fiscalOperationRuleId: draft.fiscalOperationRuleId?.toLowerCase(),
    origin,
    sourceDocumentId: draft.sourceDocumentId?.toLowerCase(),
    serviceOrderId: draft.serviceOrderId?.toLowerCase(),
    opportunityId: draft.opportunityId?.toLowerCase(),
    contractId: draft.contractId?.toLowerCase(),
    ownerId: requiredReference(draft.ownerId),
    approvedDiscountBy: reference(draft.approvedDiscountBy),
    priceTaxMode: shownPriceTaxMode(draft.priceTaxMode),
    isDemo: draft.isDemo ?? false,
    legacySource: legacy(draft.legacySource),
  });
}

/** Volta o documento gravado para a forma de rascunho (base de uma alteração). */
export function draftFromDocument(doc: SalesDocument, legacySource?: string): SalesDocumentDraft {
  return defined<SalesDocumentDraft>({
    id: doc.id,
    kind: doc.kind,
    number: doc.number,
    status: doc.status,
    partyId: doc.partyId,
    salespersonId: doc.salespersonId,
    priceListId: doc.priceListId,
    issueDate: doc.issueDate,
    validUntil: doc.validUntil,
    deliveryDate: doc.deliveryDate,
    financeCategoryId: doc.financeCategoryId,
    costCenterId: doc.costCenterId,
    bankAccountId: doc.bankAccountId,
    items: doc.items.map((item) => defined({
      itemId: item.itemId, variantId: item.variantId, description: item.description, quantity: item.quantity,
      unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, costCents: item.costCents,
    })),
    discount: { ...doc.discount },
    freightCents: doc.freightCents,
    otherCostsCents: doc.otherCostsCents,
    taxesOnTopCents: doc.totals.taxesOnTopCents,
    priceTaxMode: doc.priceTaxMode,
    installments: doc.installments.map((installment) => ({ ...installment })),
    notes: doc.notes,
    internalNotes: doc.internalNotes,
    fiscalNotes: doc.fiscalNotes,
    fiscalOperationNature: doc.fiscalOperationNature,
    fiscalOperationRuleId: doc.fiscalOperationRuleId,
    origin: doc.origin,
    sourceDocumentId: doc.sourceDocumentId,
    serviceOrderId: doc.serviceOrderId,
    opportunityId: doc.opportunityId,
    contractId: doc.contractId,
    ownerId: doc.ownerId,
    approvedDiscountBy: doc.approvedDiscountBy,
    isDemo: doc.isDemo,
    legacySource,
  });
}

const PATCHABLE = new Set<string>([
  'partyId', 'issueDate', 'items', 'freightCents', 'otherCostsCents', 'taxesOnTopCents', 'installments', 'ownerId', 'salespersonId', 'priceListId',
  'validUntil', 'deliveryDate', 'financeCategoryId', 'costCenterId', 'bankAccountId', 'discount', 'notes', 'internalNotes',
  'fiscalNotes', 'fiscalOperationNature', 'fiscalOperationRuleId', 'opportunityId', 'contractId', 'approvedDiscountBy',
]);

/**
 * Aplica a alteração sobre o documento atual e confere tudo de novo. Campo informado conta como
 * alterado (mesmo com o mesmo valor): na venda confirmada só passam `notes` e `internalNotes`
 * (`SALE_LOCKED`) — e o vendedor só quando a venda ainda não tem nenhum (F2-FIX16).
 */
export function mergeSalesPatch(current: SalesDocument, patch: SalesDocumentPatch, legacySource?: string): PreparedSalesDocument {
  if (!patch || typeof patch !== 'object') throw invalid();
  const fields = Object.keys(patch).filter((key) => (patch as Record<string, unknown>)[key] !== undefined);
  if (fields.some((field) => !PATCHABLE.has(field))) throw invalid();
  if (fields.length === 0) throw invalid();
  // F2-FIX16: o vendedor da venda confirmada não muda; a única exceção é LIGAR o vendedor numa venda
  // que ficou sem nenhum (o PDV, quando o vendedor é cadastrado depois da venda, liga e gera a comissão
  // na mesma transação). A tela de Vendas nem chega aqui com o vendedor (SalesService.lockedPatch).
  const attachingSalesperson = current.kind === 'venda' && current.status === 'confirmada' && !current.salespersonId
    && typeof (patch as Record<string, unknown>).salespersonId === 'string';
  // F3-H3: o DONO da venda confirmada pode mudar (SalesService.lockedPatch exige sales.approve e repassa
  // os títulos em aberto; o guarda do banco aceita owner_id só em venda confirmada).
  const transferringOwner = current.kind === 'venda' && current.status === 'confirmada'
    && typeof (patch as Record<string, unknown>).ownerId === 'string';
  // F4-H1: a natureza de operação (regra da C2) da VENDA CONFIRMADA pode ser escolhida/trocada enquanto não há nota viva
  // (SalesService confere a nota; o guarda do banco também, migração 20261210000850).
  const choosingFiscalRule = current.kind === 'venda' && current.status === 'confirmada' && fields.includes('fiscalOperationRuleId');
  const locked = fields.filter((field) => !(attachingSalesperson && field === 'salespersonId') && !(transferringOwner && field === 'ownerId')
    && !(choosingFiscalRule && field === 'fiscalOperationRuleId'));
  if (locked.length > 0 || !(attachingSalesperson || transferringOwner || choosingFiscalRule)) assertEditable(current, locked);
  const draft = draftFromDocument(current, legacySource) as unknown as Record<string, unknown>;
  for (const field of fields) {
    const value = (patch as Record<string, unknown>)[field];
    if (value === null) delete draft[field];
    else draft[field] = value;
  }
  return prepareSalesDocument(draft as unknown as SalesDocumentDraft);
}


export function prepareSettings(current: SalesSettings, patch: SalesSettingsPatch): SalesSettings {
  if (!patch || typeof patch !== 'object') throw new SalesError('SALES_SETTINGS_INVALID');
  const next: SalesSettings = { ...current };
  const integer = (value: unknown, min: number, max: number): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new SalesError('SALES_SETTINGS_INVALID');
    return value;
  };
  if (patch.maxDiscountBp !== undefined) next.maxDiscountBp = integer(patch.maxDiscountBp, 0, 10000);
  if (patch.defaultValidityDays !== undefined) next.defaultValidityDays = integer(patch.defaultValidityDays, 1, SALES_LIMITS.maxValidityDays);
  if (patch.defaultInstallments !== undefined) next.defaultInstallments = integer(patch.defaultInstallments, 1, SALES_LIMITS.maxInstallments);
  if (patch.defaultIntervalDays !== undefined) next.defaultIntervalDays = integer(patch.defaultIntervalDays, 0, SALES_LIMITS.maxIntervalDays);
  if (patch.quoteFooter === null) {
    delete next.quoteFooter;
  } else if (patch.quoteFooter !== undefined) {
    if (typeof patch.quoteFooter !== 'string' || patch.quoteFooter.length > SALES_LIMITS.maxQuoteFooterLength) throw new SalesError('SALES_SETTINGS_INVALID');
    if (patch.quoteFooter.trim().length === 0) delete next.quoteFooter;
    else next.quoteFooter = patch.quoteFooter;
  }
  if (patch.priceTaxMode !== undefined) {
    if (!isPriceTaxMode(patch.priceTaxMode)) throw new SalesError('SALES_SETTINGS_INVALID');
    if (patch.priceTaxMode === DEFAULT_PRICE_TAX_MODE) delete next.priceTaxMode;
    else next.priceTaxMode = patch.priceTaxMode;
  }
  if (patch.commissionTaxBase !== undefined) {
    if (!isCommissionTaxBase(patch.commissionTaxBase)) throw new SalesError('SALES_SETTINGS_INVALID');
    if (patch.commissionTaxBase === DEFAULT_COMMISSION_TAX_BASE) delete next.commissionTaxBase;
    else next.commissionTaxBase = patch.commissionTaxBase;
  }
  return next;
}

/** R27: o padrão não aparece (documento e resposta iguais aos de antes); só o preço sem imposto é dito. */
export function shownPriceTaxMode(mode: PriceTaxMode | undefined): PriceTaxMode | undefined {
  return mode === DEFAULT_PRICE_TAX_MODE ? undefined : mode;
}

/** Tira as chaves `undefined`: campo opcional ausente nunca vira `undefined` explícito. */
export function defined<T>(value: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null)) as T;
}

function normalizeDiscount(discount: SalesDiscount | undefined): SalesDiscount {
  if (discount === undefined) return { type: 'valor', value: 0 };
  if (!discount || typeof discount !== 'object' || (discount.type !== 'valor' && discount.type !== 'percentual')) throw new SalesError('SALES_DISCOUNT_INVALID');
  return { type: discount.type, value: discount.value };
}

function optionalUuid(value: unknown): boolean {
  return value === undefined || isUuid(value);
}

function reference(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid();
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > SALES_LIMITS.maxReferenceLength) throw invalid();
  return trimmed;
}

function requiredReference(value: unknown): string {
  const checked = reference(value);
  if (checked === undefined) throw invalid();
  return checked;
}

function text(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw invalid();
  return value.trim().length === 0 ? undefined : value;
}

function legacy(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 100) throw invalid();
  return value;
}

function invalid(): SalesError {
  return new SalesError('SALES_INVALID');
}


/** Página da listagem: padrão 1 × 50, no máximo 200 por página. */
export function listPage(query: { page?: number; pageSize?: number }): { page: number; pageSize: number } {
  const page = Number.isSafeInteger(query.page) && (query.page ?? 0) >= 1 ? query.page! : 1;
  const size = Number.isSafeInteger(query.pageSize) && (query.pageSize ?? 0) >= 1 ? query.pageSize! : 50;
  return { page, pageSize: Math.min(size, 200) };
}

/** Palavras da busca (até 8, cada uma até 80 caracteres). */
export function salesSearchTokens(search: string | undefined): string[] {
  return (search ?? '').trim().split(/\s+/u).filter((token) => token.length > 0).slice(0, 8).map((token) => token.slice(0, 80));
}

/** Mesma ideia de dz23_private.search_normalize: minúsculas e sem acento. */
export function normalizeSalesSearch(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

/** Resumo da lista: sem linhas e parcelas, com a contagem de linhas. */
export function summarize(doc: SalesDocument): SalesDocumentSummary {
  const { items, installments: _installments, ...rest } = doc;
  return { ...rest, itemCount: items.length };
}

export function checkEventReason(reason: unknown): string | undefined {
  if (reason === undefined) return undefined;
  if (typeof reason !== 'string' || reason.length > 1000) throw invalid();
  return reason.trim().length === 0 ? undefined : reason;
}

export function checkActor(actorId: unknown): string {
  if (typeof actorId !== 'string' || actorId.trim().length === 0 || actorId.length > 200) throw invalid();
  return actorId;
}

export function checkScope(scope: SalesScope): SalesScope {
  if (!scope || typeof scope.tenantId !== 'string' || typeof scope.companyId !== 'string' || !scope.tenantId.trim() || !scope.companyId.trim()) {
    throw invalid();
  }
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}
