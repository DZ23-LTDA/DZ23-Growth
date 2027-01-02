import { randomUUID } from 'node:crypto';

import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lte, notInArray, sql } from 'drizzle-orm';

import { toCents } from '../../../shared/src/money.js';
import { DEFAULT_COMMISSION_TAX_BASE, DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { DEFAULT_SALES_SETTINGS, SALES_CANCELLED_STATUSES } from '../../../shared/src/sales.js';
import { versionOf } from '../database/row-version.js';
import { escapeLikePattern } from '../search/search-text.js';

import { SalesError } from './sales.errors.js';
import {
  checkActor,
  checkEventReason,
  checkScope,
  defined,
  isUuid,
  listPage,
  mergeSalesPatch,
  prepareSalesDocument,
  prepareSettings,
  salesSearchTokens,
  shownPriceTaxMode,
} from './sales-prepare.js';
import { assertTransition } from './sales-state.js';
import { canonicalQuantity } from './sales-totals.js';
import {
  salesDocumentEvents,
  salesDocumentInstallments,
  salesDocumentItems,
  salesDocuments,
  salesSettings,
} from './sales.schema.js';

import type {
  SalesDocument,
  SalesDocumentEvent,
  SalesDocumentKind,
  SalesDocumentStatus,
  SalesSettings,
} from '../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { SalesErrorCode } from './sales.errors.js';
import type { PreparedSalesDocument, PreparedSalesItem } from './sales-prepare.js';
import type {
  SalesDocumentEventRow,
  SalesDocumentInstallmentRow,
  SalesDocumentItemRow,
  SalesDocumentRow,
} from './sales.schema.js';
import type {
  Change,
  SalesDocumentDraft,
  SalesDocumentPatch,
  SalesDocumentSummary,
  SalesListQuery,
  SalesListResult,
  SalesRepository,
  SalesScope,
  SalesSettingsPatch,
} from './sales.types.js';

const CANCELLED = [...SALES_CANCELLED_STATUSES] as string[];
/** FIX-REV-E: a versão que a tela lê e devolve (microssegundos do banco). */
const DOCUMENT_COLUMNS = { ...getTableColumns(salesDocuments), version: versionOf(salesDocuments.updatedAt) };

/** Recusa do banco → erro de domínio (restrição pelo nome; gatilhos pela mensagem). */
const CONSTRAINT_ERRORS: Record<string, SalesErrorCode> = {
  sales_documents_pkey: 'SALES_ID_DUPLICATE',
  sales_documents_number_key: 'SALES_NUMBER_DUPLICATE',
  uq_sales_documents_source: 'SALES_SOURCE_ALREADY_CONVERTED',
  sales_documents_party_fkey: 'SALES_PARTY_NOT_FOUND',
  sales_documents_opportunity_fkey: 'SALES_INVALID',
  sales_documents_salesperson_fkey: 'SALES_SALESPERSON_NOT_FOUND',
  sales_documents_price_list_fkey: 'SALES_PRICE_LIST_NOT_FOUND',
  sales_documents_source_fkey: 'SALES_SOURCE_NOT_FOUND',
  // F5-E4: uma venda viva por OS; a OS é da mesma empresa.
  uq_sales_documents_service_order: 'SALES_SERVICE_ORDER_ALREADY_BILLED',
  sales_documents_service_order_fkey: 'SALES_INVALID',
  sales_documents_service_order_check: 'SALES_INVALID',
  sales_document_items_item_fkey: 'SALES_ITEM_NOT_FOUND',
  sales_document_items_variant_fkey: 'SALES_ITEM_NOT_FOUND',
};
const TRIGGER_ERRORS: Record<string, SalesErrorCode> = {
  SALE_LOCKED: 'SALE_LOCKED',
  SALES_TRANSITION_INVALID: 'SALES_TRANSITION_INVALID',
  SALES_TOTALS_MISMATCH: 'SALES_TOTALS_MISMATCH',
};

type DocumentMeta = { doc: SalesDocument; legacySource?: string | undefined };

/**
 * F2-C2: documentos de venda no Postgres. Leituras abrem `withTenantScope` (o RLS da empresa
 * decide) e ainda filtram tenant_id/company_id (índice); escritas rodam na transação de quem chama,
 * que já está no escopo da empresa (C4 junta a auditoria na mesma transação). O banco é a última
 * linha de defesa: número e conversão ativa únicos, FKs compostas, transição pela tabela, documento
 * travado e totais conferidos na confirmação — a recusa dele vira o mesmo SalesError da conferência
 * prévia.
 */
export class DrizzleSalesRepository implements SalesRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  private read<T>(scope: SalesScope, tx: DatabaseTransaction | undefined, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    const checked = checkScope(scope);
    return tx ? work(tx) : this.database.withTenantScope(checked, work);
  }

  async create(tx: DatabaseTransaction, scope: SalesScope, draft: SalesDocumentDraft, actorId: string): Promise<SalesDocument> {
    const checked = checkScope(scope);
    const actor = checkActor(actorId);
    const prepared = prepareSalesDocument(draft);
    const id = prepared.id ?? randomUUID();
    await guard(tx.insert(salesDocuments).values({
      id,
      tenantId: checked.tenantId,
      companyId: checked.companyId,
      kind: prepared.kind,
      number: prepared.number,
      status: prepared.status,
      origin: prepared.origin,
      sourceDocumentId: prepared.sourceDocumentId ?? null,
      serviceOrderId: prepared.serviceOrderId ?? null,
      isDemo: prepared.isDemo,
      ...headerColumns(prepared),
      createdBy: actor,
      updatedBy: actor,
    }));
    await this.insertLines(tx, checked, id, prepared, actor, true);
    await this.recordEvent(tx, checked, id, null, prepared.status, actor, undefined);
    const created = await this.load(tx, checked, id, false);
    if (!created) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    return created.doc;
  }

  async get(scope: SalesScope, id: string, tx?: DatabaseTransaction): Promise<SalesDocument | null> {
    if (!isUuid(id)) return null;
    return this.read(scope, tx, async (t) => (await this.load(t, checkScope(scope), id, false))?.doc ?? null);
  }

  async getMany(scope: SalesScope, ids: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, SalesDocument>> {
    const wanted = [...new Set(ids.filter(isUuid).map((id) => id.toLowerCase()))];
    if (wanted.length === 0) return new Map();
    return this.read(scope, tx, async (t) => new Map((await this.loadMany(t, checkScope(scope), wanted, false)).map(({ doc }) => [doc.id, doc])));
  }

  async lock(tx: DatabaseTransaction, scope: SalesScope, id: string): Promise<SalesDocument | null> {
    if (!isUuid(id)) return null;
    return (await this.load(tx, checkScope(scope), id, true))?.doc ?? null;
  }

  async findActiveBySource(scope: SalesScope, sourceDocumentId: string, kind: SalesDocumentKind, tx?: DatabaseTransaction): Promise<SalesDocument | null> {
    if (!isUuid(sourceDocumentId)) return null;
    return this.read(scope, tx, async (t) => {
      const checked = checkScope(scope);
      const [row] = await t.select({ id: salesDocuments.id }).from(salesDocuments)
        .where(and(
          eq(salesDocuments.tenantId, checked.tenantId),
          eq(salesDocuments.companyId, checked.companyId),
          eq(salesDocuments.sourceDocumentId, sourceDocumentId.toLowerCase()),
          eq(salesDocuments.kind, kind),
          notInArray(salesDocuments.status, CANCELLED as SalesDocumentStatus[]),
        ))
        .limit(1);
      return row ? (await this.load(t, checked, row.id, false))?.doc ?? null : null;
    });
  }

  async findActiveByServiceOrder(scope: SalesScope, serviceOrderId: string, tx?: DatabaseTransaction): Promise<SalesDocument | null> {
    if (!isUuid(serviceOrderId)) return null;
    return this.read(scope, tx, async (t) => {
      const checked = checkScope(scope);
      const [row] = await t.select({ id: salesDocuments.id }).from(salesDocuments)
        .where(and(
          eq(salesDocuments.tenantId, checked.tenantId),
          eq(salesDocuments.companyId, checked.companyId),
          eq(salesDocuments.serviceOrderId, serviceOrderId.toLowerCase()),
          notInArray(salesDocuments.status, CANCELLED as SalesDocumentStatus[]),
        ))
        .limit(1);
      return row ? (await this.load(t, checked, row.id, false))?.doc ?? null : null;
    });
  }

  async list(scope: SalesScope, query: SalesListQuery, tx?: DatabaseTransaction): Promise<SalesListResult> {
    const checked = checkScope(scope);
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return { items: [], total: 0 };
    for (const id of [query.partyId, query.salespersonId]) if (id !== undefined && !isUuid(id)) return { items: [], total: 0 };
    const { page, pageSize } = listPage(query);
    return this.read(checked, tx, async (t) => {
      const search = query.search?.trim() ?? '';
      const conditions = [
        eq(salesDocuments.tenantId, checked.tenantId),
        eq(salesDocuments.companyId, checked.companyId),
        isNull(salesDocuments.deletedAt),
        query.kind === undefined ? undefined : eq(salesDocuments.kind, query.kind),
        query.origin === undefined ? undefined : eq(salesDocuments.origin, query.origin),
        query.status === undefined || query.status.length === 0 ? undefined : inArray(salesDocuments.status, typeof query.status === 'string' ? [query.status] : [...query.status]),
        query.partyId === undefined ? undefined : eq(salesDocuments.partyId, query.partyId.toLowerCase()),
        query.salespersonId === undefined ? undefined : eq(salesDocuments.salespersonId, query.salespersonId.toLowerCase()),
        query.ownerIds === undefined ? undefined : inArray(salesDocuments.ownerId, [...query.ownerIds]),
        query.issuedFrom === undefined ? undefined : gte(salesDocuments.issueDate, query.issuedFrom),
        query.issuedTo === undefined ? undefined : lte(salesDocuments.issueDate, query.issuedTo),
        query.includeDemo === false ? eq(salesDocuments.isDemo, false) : undefined,
      ];
      if (/^\d{1,15}$/u.test(search)) {
        conditions.push(eq(salesDocuments.number, Number(search)));
      } else if (search.length > 0) {
        const tokens = salesSearchTokens(search);
        const normalized = await t.execute(sql`SELECT dz23_private.search_normalize(token) AS term FROM pg_catalog.unnest(${sql.param(tokens)}::text[]) AS token`);
        for (const row of normalized.rows as Array<{ term: string | null }>) {
          const term = (row.term ?? '').trim();
          if (term.length > 0) conditions.push(sql`${salesDocuments.searchText} LIKE ${`%${escapeLikePattern(term)}%`}`);
        }
      }
      const where = and(...conditions);
      const [{ total } = { total: 0 }] = await t.select({ total: sql<number>`pg_catalog.count(*)::int` }).from(salesDocuments).where(where);
      const rows = await t.select({
        doc: salesDocuments,
        version: DOCUMENT_COLUMNS.version,
        // Correlação escrita por extenso: dentro do sql`` o Drizzle não qualifica a coluna com a tabela.
        itemCount: sql<number>`(SELECT pg_catalog.count(*)::int FROM public.sales_document_items AS line WHERE line.tenant_id = "sales_documents"."tenant_id" AND line.company_id = "sales_documents"."company_id" AND line.document_id = "sales_documents"."id")`,
      }).from(salesDocuments)
        .where(where)
        .orderBy(desc(salesDocuments.issueDate), desc(salesDocuments.number), asc(salesDocuments.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      return {
        total: Number(total),
        items: rows.map(({ doc, version, itemCount }): SalesDocumentSummary => ({ ...headerFromRow({ ...doc, version }), itemCount: Number(itemCount) })),
      };
    });
  }

  async update(tx: DatabaseTransaction, scope: SalesScope, id: string, patch: SalesDocumentPatch, actorId: string): Promise<Change<SalesDocument>> {
    const checked = checkScope(scope);
    const actor = checkActor(actorId);
    const current = isUuid(id) ? await this.load(tx, checked, id, true) : null;
    if (!current) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    const prepared = mergeSalesPatch(current.doc, patch, current.legacySource);
    const linesChanged = JSON.stringify(current.doc.items.map(({ id: _id, ...line }) => line)) !== JSON.stringify(prepared.items.map(({ id: _id, ...line }) => line));
    const installmentsChanged = JSON.stringify(current.doc.installments) !== JSON.stringify(prepared.installments);
    if (linesChanged) {
      await guard(tx.delete(salesDocumentItems).where(and(byDocument(salesDocumentItems, checked, current.doc.id))));
    }
    if (installmentsChanged) {
      await guard(tx.delete(salesDocumentInstallments).where(and(byDocument(salesDocumentInstallments, checked, current.doc.id))));
    }
    await guard(tx.update(salesDocuments)
      .set({ ...headerColumns(prepared), updatedBy: actor })
      .where(and(eq(salesDocuments.tenantId, checked.tenantId), eq(salesDocuments.companyId, checked.companyId), eq(salesDocuments.id, current.doc.id))));
    if (linesChanged) await this.insertLines(tx, checked, current.doc.id, prepared, actor, true, false);
    if (installmentsChanged) await this.insertLines(tx, checked, current.doc.id, prepared, actor, false, true);
    const after = await this.load(tx, checked, current.doc.id, false);
    if (!after) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    return { before: current.doc, after: after.doc };
  }

  async transition(tx: DatabaseTransaction, scope: SalesScope, id: string, to: SalesDocumentStatus, actorId: string, reason?: string): Promise<Change<SalesDocument>> {
    const checked = checkScope(scope);
    const actor = checkActor(actorId);
    const checkedReason = checkEventReason(reason);
    const current = isUuid(id) ? await this.load(tx, checked, id, true) : null;
    if (!current) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    assertTransition(current.doc.kind, current.doc.status, to);
    await guard(tx.update(salesDocuments)
      .set({ status: to, updatedBy: actor })
      .where(and(eq(salesDocuments.tenantId, checked.tenantId), eq(salesDocuments.companyId, checked.companyId), eq(salesDocuments.id, current.doc.id))));
    await this.recordEvent(tx, checked, current.doc.id, current.doc.status, to, actor, checkedReason);
    const after = await this.load(tx, checked, current.doc.id, false);
    if (!after) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    return { before: current.doc, after: after.doc };
  }

  async listEvents(scope: SalesScope, id: string, tx?: DatabaseTransaction): Promise<SalesDocumentEvent[]> {
    if (!isUuid(id)) return [];
    return this.read(scope, tx, async (t) => {
      const checked = checkScope(scope);
      const rows = await t.select().from(salesDocumentEvents)
        .where(and(byDocument(salesDocumentEvents, checked, id.toLowerCase())))
        .orderBy(asc(salesDocumentEvents.createdAt), asc(salesDocumentEvents.id));
      return rows.map(eventFromRow);
    });
  }

  async getSettings(scope: SalesScope, tx?: DatabaseTransaction): Promise<SalesSettings> {
    return this.read(scope, tx, async (t) => {
      const checked = checkScope(scope);
      const [row] = await t.select().from(salesSettings)
        .where(and(eq(salesSettings.tenantId, checked.tenantId), eq(salesSettings.companyId, checked.companyId)))
        .limit(1);
      if (!row) return { ...DEFAULT_SALES_SETTINGS };
      return defined<SalesSettings>({
        maxDiscountBp: row.maxDiscountBp,
        defaultValidityDays: row.defaultValidityDays,
        defaultInstallments: row.defaultInstallments,
        defaultIntervalDays: row.defaultIntervalDays,
        quoteFooter: row.quoteFooter ?? undefined,
        priceTaxMode: shownPriceTaxMode(row.priceTaxMode),
        commissionTaxBase: row.commissionTaxBase === DEFAULT_COMMISSION_TAX_BASE ? undefined : row.commissionTaxBase,
      });
    });
  }

  async saveSettings(tx: DatabaseTransaction, scope: SalesScope, patch: SalesSettingsPatch, actorId: string): Promise<Change<SalesSettings>> {
    const checked = checkScope(scope);
    const actor = checkActor(actorId);
    const before = await this.getSettings(checked, tx);
    const after = prepareSettings(before, patch);
    const values = {
      maxDiscountBp: after.maxDiscountBp,
      defaultValidityDays: after.defaultValidityDays,
      defaultInstallments: after.defaultInstallments,
      defaultIntervalDays: after.defaultIntervalDays,
      quoteFooter: after.quoteFooter ?? null,
      priceTaxMode: after.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE,
      commissionTaxBase: after.commissionTaxBase ?? DEFAULT_COMMISSION_TAX_BASE,
      updatedBy: actor,
    };
    await tx.insert(salesSettings)
      .values({ tenantId: checked.tenantId, companyId: checked.companyId, ...values, createdBy: actor })
      .onConflictDoUpdate({ target: [salesSettings.tenantId, salesSettings.companyId], set: { ...values, updatedAt: sql`pg_catalog.now()` } });
    return { before, after };
  }

  private async load(tx: DatabaseTransaction, scope: SalesScope, id: string, lock: boolean): Promise<DocumentMeta | null> {
    return (await this.loadMany(tx, scope, [id.toLowerCase()], lock))[0] ?? null;
  }

  private async loadMany(tx: DatabaseTransaction, scope: SalesScope, ids: readonly string[], lock: boolean): Promise<DocumentMeta[]> {
    const query = tx.select(DOCUMENT_COLUMNS).from(salesDocuments)
      .where(and(
        eq(salesDocuments.tenantId, scope.tenantId),
        eq(salesDocuments.companyId, scope.companyId),
        inArray(salesDocuments.id, [...ids]),
        isNull(salesDocuments.deletedAt),
      ))
      .orderBy(asc(salesDocuments.id));
    const rows = lock ? await query.for('update') : await query;
    if (rows.length === 0) return [];
    const found = rows.map((row) => row.id);
    const [items, installments] = await Promise.all([
      tx.select().from(salesDocumentItems).where(byDocument(salesDocumentItems, scope, ...found)).orderBy(asc(salesDocumentItems.position)),
      tx.select().from(salesDocumentInstallments).where(byDocument(salesDocumentInstallments, scope, ...found)).orderBy(asc(salesDocumentInstallments.number)),
    ]);
    const itemsOf = byDocumentId(items);
    const installmentsOf = byDocumentId(installments);
    return rows.map((row) => ({
      doc: {
        ...headerFromRow(row), items: (itemsOf.get(row.id) ?? []).map(itemFromRow),
        installments: (installmentsOf.get(row.id) ?? []).map(installmentFromRow),
      },
      legacySource: row.legacySource ?? undefined,
    }));
  }

  private async insertLines(tx: DatabaseTransaction, scope: SalesScope, documentId: string, prepared: PreparedSalesDocument, actor: string, items: boolean, installments = true): Promise<void> {
    if (items && prepared.items.length > 0) {
      await guard(tx.insert(salesDocumentItems).values(prepared.items.map((item, index) => itemColumns(scope, documentId, item, index, actor))));
    }
    if (installments && prepared.installments.length > 0) {
      await guard(tx.insert(salesDocumentInstallments).values(prepared.installments.map((installment) => ({
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        documentId,
        number: installment.number,
        dueDate: installment.dueDate,
        amount: centsToDecimal(installment.amountCents),
        method: installment.method,
        createdBy: actor,
        updatedBy: actor,
      }))));
    }
  }

  private async recordEvent(tx: DatabaseTransaction, scope: SalesScope, documentId: string, from: SalesDocumentStatus | null, to: SalesDocumentStatus, actor: string, reason: string | undefined): Promise<void> {
    await guard(tx.insert(salesDocumentEvents).values({
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      documentId,
      fromStatus: from,
      toStatus: to,
      reason: reason ?? null,
      // Hora do relógio (não a do início da transação): criação e mudança na mesma transação ficam em ordem.
      createdAt: sql`pg_catalog.clock_timestamp()`,
      createdBy: actor,
    }));
  }
}

/** Centavos → texto decimal do `numeric(14,2)` ("1999" → "19.99"), sem float. */
export function centsToDecimal(cents: number): string {
  const negative = cents < 0;
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

type PgFailure = { code?: string; constraint?: string; message?: string; cause?: PgFailure };

/** Traduz a recusa do banco (único, FK, gatilho) para `SalesError`; o resto sobe como veio. */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    let failure = error as PgFailure | undefined;
    for (let depth = 0; failure && depth < 5; depth += 1) {
      if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint] && (failure.code === '23505' || failure.code === '23503')) {
        throw new SalesError(CONSTRAINT_ERRORS[failure.constraint]!);
      }
      if (failure.message && TRIGGER_ERRORS[failure.message]) throw new SalesError(TRIGGER_ERRORS[failure.message]!);
      failure = failure.cause;
    }
    throw error;
  }
}

/** As linhas de cada documento, na ordem em que vieram. */
function byDocumentId<Row extends { documentId: string }>(rows: readonly Row[]): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const list = grouped.get(row.documentId);
    if (list) list.push(row);
    else grouped.set(row.documentId, [row]);
  }
  return grouped;
}

function byDocument(table: typeof salesDocumentItems | typeof salesDocumentInstallments | typeof salesDocumentEvents, scope: SalesScope, ...documentIds: string[]) {
  return and(eq(table.tenantId, scope.tenantId), eq(table.companyId, scope.companyId), inArray(table.documentId, documentIds));
}

/** Colunas que a alteração regrava (as fixas — tipo, número, origem, criação — ficam de fora). */
function headerColumns(doc: PreparedSalesDocument) {
  return {
    partyId: doc.partyId,
    salespersonId: doc.salespersonId ?? null,
    priceListId: doc.priceListId ?? null,
    issueDate: doc.issueDate,
    validUntil: doc.validUntil ?? null,
    deliveryDate: doc.deliveryDate ?? null,
    financeCategoryId: doc.financeCategoryId ?? null,
    costCenterId: doc.costCenterId ?? null,
    bankAccountId: doc.bankAccountId ?? null,
    discountType: doc.discount.type,
    discountPercentBp: doc.discount.type === 'percentual' ? doc.discount.value : null,
    itemsTotal: centsToDecimal(doc.totals.itemsCents),
    discount: centsToDecimal(doc.totals.discountCents),
    freight: centsToDecimal(doc.totals.freightCents),
    otherCosts: centsToDecimal(doc.totals.otherCostsCents),
    taxesOnTopCents: doc.totals.taxesOnTopCents ?? 0,
    priceTaxMode: doc.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE,
    total: centsToDecimal(doc.totals.totalCents),
    notes: doc.notes ?? null,
    internalNotes: doc.internalNotes ?? null,
    fiscalNotes: doc.fiscalNotes ?? null,
    fiscalOperationNature: doc.fiscalOperationNature ?? null,
    fiscalOperationRuleId: doc.fiscalOperationRuleId ?? null,
    opportunityId: doc.opportunityId ?? null,
    contractId: doc.contractId ?? null,
    ownerId: doc.ownerId,
    approvedDiscountBy: doc.approvedDiscountBy ?? null,
    legacySource: doc.legacySource ?? null,
  };
}

function itemColumns(scope: SalesScope, documentId: string, item: PreparedSalesItem, index: number, actor: string) {
  return {
    ...(item.id ? { id: item.id } : {}),
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    documentId,
    position: index + 1,
    itemId: item.itemId,
    variantId: item.variantId ?? null,
    description: item.description,
    quantity: item.quantity,
    unitPrice: centsToDecimal(item.unitPriceCents),
    discount: centsToDecimal(item.discountCents ?? 0),
    cost: item.costCents === undefined ? null : centsToDecimal(item.costCents),
    lineTotal: centsToDecimal(item.lineTotalCents),
    allocatedDiscount: centsToDecimal(item.allocatedDiscountCents),
    createdBy: actor,
    updatedBy: actor,
  };
}

function headerFromRow(row: SalesDocumentRow & { version: string }): Omit<SalesDocument, 'items' | 'installments'> {
  const totals = {
    itemsCents: toCents(row.itemsTotal),
    discountCents: toCents(row.discount),
    freightCents: toCents(row.freight),
    otherCostsCents: toCents(row.otherCosts),
    ...(row.taxesOnTopCents !== 0 ? { taxesOnTopCents: row.taxesOnTopCents } : {}),
    totalCents: toCents(row.total),
  };
  return defined<Omit<SalesDocument, 'items' | 'installments'>>({
    id: row.id,
    kind: row.kind,
    number: Number(row.number),
    status: row.status,
    partyId: row.partyId,
    salespersonId: row.salespersonId,
    priceListId: row.priceListId,
    issueDate: row.issueDate,
    validUntil: row.validUntil,
    deliveryDate: row.deliveryDate,
    financeCategoryId: row.financeCategoryId,
    costCenterId: row.costCenterId,
    bankAccountId: row.bankAccountId,
    discount: row.discountType === 'percentual'
      ? { type: 'percentual', value: row.discountPercentBp ?? 0 }
      : { type: 'valor', value: totals.discountCents },
    freightCents: totals.freightCents,
    otherCostsCents: totals.otherCostsCents,
    totals,
    notes: row.notes,
    internalNotes: row.internalNotes,
    fiscalNotes: row.fiscalNotes,
    fiscalOperationNature: row.fiscalOperationNature,
    fiscalOperationRuleId: row.fiscalOperationRuleId,
    origin: row.origin,
    sourceDocumentId: row.sourceDocumentId,
    serviceOrderId: row.serviceOrderId,
    opportunityId: row.opportunityId,
    contractId: row.contractId,
    ownerId: row.ownerId,
    approvedDiscountBy: row.approvedDiscountBy,
    priceTaxMode: shownPriceTaxMode(row.priceTaxMode),
    isDemo: row.isDemo,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    updatedBy: row.updatedBy,
  });
}

function itemFromRow(row: SalesDocumentItemRow): SalesDocument['items'][number] {
  const discountCents = toCents(row.discount);
  return defined<SalesDocument['items'][number]>({
    id: row.id,
    itemId: row.itemId,
    variantId: row.variantId,
    description: row.description,
    quantity: canonicalQuantity(row.quantity),
    unitPriceCents: toCents(row.unitPrice),
    discountCents: discountCents > 0 ? discountCents : undefined,
    costCents: row.cost === null ? undefined : toCents(row.cost),
    lineTotalCents: toCents(row.lineTotal),
    allocatedDiscountCents: toCents(row.allocatedDiscount),
  });
}

function installmentFromRow(row: SalesDocumentInstallmentRow): SalesDocument['installments'][number] {
  return { number: row.number, dueDate: row.dueDate, amountCents: toCents(row.amount), method: row.method };
}

function eventFromRow(row: SalesDocumentEventRow): SalesDocumentEvent {
  return defined<SalesDocumentEvent>({
    id: row.id,
    documentId: row.documentId,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    reason: row.reason,
    actorId: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  });
}
