import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { businessDateOf, DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { centsOf, iso, queryRows, textOrNull } from '../purchase-db.js';

import type { NoteAmountDue } from '../../../../shared/src/acquisition-reform.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseScope } from '../purchases.types.js';
import type { InMemoryReceivedDocuments } from '../xml-entry/received-document.reader.js';

/**
 * F5-C4: o que a conta a pagar do recebimento e o último custo leem e gravam, sempre na transação de quem chama (escopo da
 * empresa, RLS); nenhum método abre conexão (teste `f5-sem-segunda-conexao.test.ts`).
 *
 *   public.fiscal_received_documents (F4) — a nota recebida, travada (`FOR UPDATE`, a mesma trava da tela da F4 e da entrada
 *                                          por XML: quem chega depois vê a conta do primeiro); `payable_document_id` é gravado
 *                                          UMA vez (UPDATE só com a coluna vazia; o gatilho da F1 recusa trocar).
 *   public.parties (F2)                  — prazo de pagamento do cadastro do fornecedor (`payment_terms_days`).
 *   public.catalog_items (F2)            — último custo de compra (colunas da migração 20261213000800), linhas do produto
 *                                          travadas em ordem de id; a regra "nunca para trás" também está no gatilho.
 *   public.purchase_cost_alerts (F5-C4)  — alerta de alta do custo, um por recebimento e produto.
 * O título é gravado pelo `FinanceLedgerService` da F3 (nunca SQL em fin_* aqui).
 */
export interface PayableNote {
  id: string;
  accessKey: string;
  model: string;
  environment: string;
  /** Situação no emissor (autorizada, cancelada, denegada…). */
  status: string;
  manifestationStatus: string;
  emitterCnpj: string;
  emitterName: string | null;
  /** Total da nota (vNF) em centavos. Na nota de 2027 em diante ele NÃO tem CBS nem IBS: a conta usa `amountDue`. */
  totalCents: number | null;
  /** FIX-CUSTO-2027: o valor devido lido do XML na captura (`fiscal_received_documents.amount_due_*`); ausente ou null = não lido. */
  amountDue?: NoteAmountDue | null;
  /** Data da emissão no fuso do estabelecimento (AAAA-MM-DD). */
  issuedOn: string | null;
  payableDocumentId: string | null;
}

export interface PayableNoteStore<Tx> {
  find(tx: Tx, scope: PurchaseScope, id: string, options?: { lock?: boolean }): Promise<PayableNote | null>;
  /** Liga a nota à conta; `false` se ela já estava ligada (outra gravação chegou antes). */
  setPayable(tx: Tx, scope: PurchaseScope, id: string, financeDocumentId: string, actorId: string): Promise<boolean>;
}

export interface LastPurchase { costCents: number; at: string; receiptId: string }

export interface PurchaseCostAlertRow {
  id: string;
  productId: string;
  productName: string;
  receiptId: string;
  businessUnitId: string | null;
  previousCostCents: number;
  newCostCents: number;
  increaseBp: number;
  createdAt: string;
}

export interface PurchasePayableRepository<Tx> {
  /** Prazo de pagamento (dias) do cadastro do fornecedor; null = não informado. */
  supplierTermsDays(tx: Tx, scope: PurchaseScope, partyId: string): Promise<number | null>;
  /** Último custo gravado dos produtos, com as linhas do catálogo travadas (`FOR UPDATE`, ordem de id). */
  lockLastPurchases(tx: Tx, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, LastPurchase | null>>;
  /**
   * Grava o último custo a partir do recebimento (data = criação do recebimento), só se ele é MAIS NOVO que o gravado.
   * `false` = não gravou (havia um mais novo).
   */
  setLastPurchase(tx: Tx, scope: PurchaseScope, input: { productId: string; receiptId: string; receiptCreatedAt: string; costCents: number }): Promise<boolean>;
  /** Alerta de alta (um por recebimento e produto; repetido → nada). */
  insertCostAlert(tx: Tx, scope: PurchaseScope, alert: Omit<PurchaseCostAlertRow, 'createdAt' | 'productName' | 'businessUnitId'> & { createdBy: string }): Promise<boolean>;
  /** Alertas mais novos primeiro (created_at, id); unidade: null = sem unidade; 'all' = todas (dono). */
  listCostAlerts(tx: Tx, scope: PurchaseScope, query: { visibleBusinessUnitIds: readonly string[] | 'all'; limit: number }): Promise<PurchaseCostAlertRow[]>;
  /** G-12 (triagem O9): quantos alertas a lista acima alcança no total (mesmo recorte de empresa e unidade, sem `limit`). */
  countCostAlerts(tx: Tx, scope: PurchaseScope, query: { visibleBusinessUnitIds: readonly string[] | 'all' }): Promise<number>;
  /** Último custo gravado (leitura, sem trava). */
  lastPurchases(tx: Tx, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, LastPurchase | null>>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function textArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

function issuedOnOf(issuedAt: unknown, timeZone: unknown): string | null {
  if (issuedAt === null || issuedAt === undefined) return null;
  const instant = issuedAt instanceof Date ? issuedAt : new Date(String(issuedAt));
  if (Number.isNaN(instant.getTime())) return null;
  return businessDateOf(instant, isBusinessTimeZone(timeZone) ? timeZone : DEFAULT_BUSINESS_TIME_ZONE);
}

/** FIX-CUSTO-2027: o valor devido gravado na captura do XML (`vnf` não tem valor próprio: vale o total da nota). */
export function amountDueOf(source: unknown, cents: unknown): NoteAmountDue | null {
  if (source === 'vnf') return { source: 'vnf', cents: null };
  return source === 'vnftot' || source === 'calculado' ? { source, cents: centsOf(cents) } : null;
}

function lastPurchaseOf(row: Record<string, unknown>): LastPurchase | null {
  if (row.last_purchase_receipt_id === null || row.last_purchase_receipt_id === undefined) return null;
  return { costCents: centsOf(row.last_purchase_cost_cents), at: iso(row.last_purchase_at), receiptId: String(row.last_purchase_receipt_id) };
}

export class PostgresPayableNoteStore implements PayableNoteStore<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: PurchaseScope, id: string, options: { lock?: boolean } = {}): Promise<PayableNote | null> {
    // A nota recebida tem empresa em uuid: escopo fora desse formato não tem nota.
    if (!UUID.test(id) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return null;
    const rows = await queryRows(tx, sql`
      SELECT r.id::text AS id, r.access_key, r.model, r.environment, r.provider_status, r.manifestation_status, r.issuer_cnpj, r.issuer_name,
             r.total_cents::text AS total_cents, r.issued_at, r.payable_document_id::text AS payable_document_id, e.time_zone,
             r.amount_due_source, r.amount_due_cents::text AS amount_due_cents
        FROM public.fiscal_received_documents AS r
        LEFT JOIN public.company_establishments AS e ON e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.id = r.establishment_id
       WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${id}::uuid
       ${options.lock ? sql`FOR UPDATE OF r` : sql``}`);
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id), accessKey: String(row.access_key), model: String(row.model), environment: String(row.environment), status: String(row.provider_status),
      manifestationStatus: String(row.manifestation_status), emitterCnpj: String(row.issuer_cnpj), emitterName: textOrNull(row.issuer_name),
      totalCents: row.total_cents === null || row.total_cents === undefined ? null : centsOf(row.total_cents), issuedOn: issuedOnOf(row.issued_at, row.time_zone),
      payableDocumentId: textOrNull(row.payable_document_id), amountDue: amountDueOf(row.amount_due_source, row.amount_due_cents),
    };
  }

  async setPayable(tx: DatabaseTransaction, scope: PurchaseScope, id: string, financeDocumentId: string, actorId: string): Promise<boolean> {
    const rows = await queryRows(tx, sql`UPDATE public.fiscal_received_documents
        SET payable_document_id = ${financeDocumentId}::uuid, updated_at = pg_catalog.now(), updated_by = ${actorId}
      WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND id = ${id}::uuid AND payable_document_id IS NULL
      RETURNING id::text AS id`);
    return rows.length > 0;
  }
}

export class PostgresPurchasePayableRepository implements PurchasePayableRepository<DatabaseTransaction> {
  async supplierTermsDays(tx: DatabaseTransaction, scope: PurchaseScope, partyId: string): Promise<number | null> {
    const rows = await queryRows(tx, sql`SELECT p.payment_terms_days FROM public.parties AS p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${partyId}::uuid`);
    const value = rows[0]?.payment_terms_days;
    return value === null || value === undefined ? null : Number(value);
  }

  async lockLastPurchases(tx: DatabaseTransaction, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, LastPurchase | null>> {
    return this.read(tx, scope, productIds, true);
  }

  async lastPurchases(tx: DatabaseTransaction, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, LastPurchase | null>> {
    return this.read(tx, scope, productIds, false);
  }

  private async read(tx: DatabaseTransaction, scope: PurchaseScope, productIds: readonly string[], lock: boolean): Promise<Map<string, LastPurchase | null>> {
    const map = new Map<string, LastPurchase | null>();
    if (productIds.length === 0) return map;
    const rows = await queryRows(tx, sql`
      SELECT c.id::text AS id, c.last_purchase_cost_cents::text AS last_purchase_cost_cents, c.last_purchase_at, c.last_purchase_receipt_id::text AS last_purchase_receipt_id
        FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text = ANY(${textArray(productIds)})
       ORDER BY c.id ${lock ? sql`FOR UPDATE` : sql``}`);
    for (const row of rows) map.set(String(row.id), lastPurchaseOf(row));
    return map;
  }

  async setLastPurchase(tx: DatabaseTransaction, scope: PurchaseScope, input: { productId: string; receiptId: string; costCents: number }): Promise<boolean> {
    // A data é a do recebimento gravado (não a do relógio da aplicação): o gatilho confere a mesma.
    const rows = await queryRows(tx, sql`
      UPDATE public.catalog_items AS c
         SET last_purchase_cost_cents = ${input.costCents}, last_purchase_at = r.created_at, last_purchase_receipt_id = r.id
        FROM public.purchase_receipts AS r
       WHERE r.tenant_id = c.tenant_id AND r.company_id = c.company_id AND r.id = ${input.receiptId}::uuid
         AND c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${input.productId}::uuid
         AND (c.last_purchase_at IS NULL OR c.last_purchase_at < r.created_at)
      RETURNING c.id::text AS id`);
    return rows.length > 0;
  }

  async insertCostAlert(tx: DatabaseTransaction, scope: PurchaseScope, alert: Omit<PurchaseCostAlertRow, 'createdAt' | 'productName' | 'businessUnitId'> & { createdBy: string }): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      INSERT INTO public.purchase_cost_alerts (id, tenant_id, company_id, product_id, receipt_id, previous_cost_cents, new_cost_cents, increase_bp, created_by)
      VALUES (${alert.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${alert.productId}::uuid, ${alert.receiptId}::uuid, ${alert.previousCostCents},
        ${alert.newCostCents}, ${alert.increaseBp}, ${alert.createdBy})
      ON CONFLICT (tenant_id, company_id, receipt_id, product_id) DO NOTHING
      RETURNING id::text AS id`);
    return rows.length > 0;
  }

  async listCostAlerts(tx: DatabaseTransaction, scope: PurchaseScope, query: { visibleBusinessUnitIds: readonly string[] | 'all'; limit: number }): Promise<PurchaseCostAlertRow[]> {
    const rows = await queryRows(tx, sql`
      SELECT a.id::text AS id, a.product_id::text AS product_id, c.name AS product_name, a.receipt_id::text AS receipt_id, a.business_unit_id::text AS business_unit_id,
             a.previous_cost_cents::text AS previous_cost_cents, a.new_cost_cents::text AS new_cost_cents, a.increase_bp, a.created_at
        ${costAlertsFromWhere(scope, query.visibleBusinessUnitIds)}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ${query.limit}`);
    return rows.map((row) => ({
      id: String(row.id), productId: String(row.product_id), productName: String(row.product_name), receiptId: String(row.receipt_id),
      businessUnitId: textOrNull(row.business_unit_id), previousCostCents: centsOf(row.previous_cost_cents), newCostCents: centsOf(row.new_cost_cents),
      increaseBp: Number(row.increase_bp), createdAt: iso(row.created_at),
    }));
  }

  async countCostAlerts(tx: DatabaseTransaction, scope: PurchaseScope, query: { visibleBusinessUnitIds: readonly string[] | 'all' }): Promise<number> {
    const rows = await queryRows(tx, sql`SELECT count(*)::text AS total ${costAlertsFromWhere(scope, query.visibleBusinessUnitIds)}`);
    const text = String(rows[0]?.total ?? '');
    if (!/^\d+$/u.test(text) || !Number.isSafeInteger(Number(text))) throw new Error('PURCHASE_DB_COUNT_INVALID');
    return Number(text);
  }
}

/** G-12 (triagem O9): o recorte dos alertas de custo, o MESMO na lista e na contagem (empresa, produto do catálogo e unidade). */
function costAlertsFromWhere(scope: PurchaseScope, visibleBusinessUnitIds: readonly string[] | 'all') {
  return sql`FROM public.purchase_cost_alerts AS a
        JOIN public.catalog_items AS c ON c.tenant_id = a.tenant_id AND c.company_id = a.company_id AND c.id = a.product_id
       WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId}
         ${visibleBusinessUnitIds === 'all' ? sql`` : sql`AND (a.business_unit_id IS NULL OR a.business_unit_id::text = ANY(${textArray(visibleBusinessUnitIds)}))`}`;
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes sem banco; a prova de travas, gatilhos e índices únicos está na integração)
 * ---------------------------------------------------------------------------------------------- */

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;

/**
 * Notas recebidas em memória. Com `mirror` (as notas da entrada por XML da C3), a conta ligada é a MESMA nas duas visões: a
 * C3 lê `payableDocumentId` de lá; a C4 grava aqui e espelha lá.
 */
export class InMemoryPayableNoteStore implements PayableNoteStore<unknown> {
  private readonly notes = new Map<string, PayableNote & { scope: string }>();

  constructor(private readonly mirror?: InMemoryReceivedDocuments) {}

  add(scope: PurchaseScope, note: PayableNote): this {
    this.notes.set(note.id, { ...note, scope: scopeKey(scope) });
    return this;
  }

  async find(_tx: unknown, scope: PurchaseScope, id: string): Promise<PayableNote | null> {
    const row = this.notes.get(id);
    if (!row || row.scope !== scopeKey(scope)) return null;
    const { scope: _scope, ...note } = row;
    const mirrored = this.mirror ? await this.mirror.read(undefined, scope, id) : null;
    return { ...note, payableDocumentId: mirrored ? mirrored.payableDocumentId : note.payableDocumentId };
  }

  async setPayable(_tx: unknown, scope: PurchaseScope, id: string, financeDocumentId: string): Promise<boolean> {
    const current = await this.find(undefined, scope, id);
    if (!current || current.payableDocumentId !== null) return false;
    this.notes.set(id, { ...current, payableDocumentId: financeDocumentId.toLowerCase(), scope: scopeKey(scope) });
    if (this.mirror) this.mirror.update(id, { payableDocumentId: financeDocumentId.toLowerCase() });
    return true;
  }
}

type MemoryProduct = { name: string; last: LastPurchase | null };

export class InMemoryPurchasePayableRepository implements PurchasePayableRepository<unknown> {
  private readonly terms = new Map<string, number | null>();
  private readonly products = new Map<string, MemoryProduct>();
  private readonly alerts = new Map<string, PurchaseCostAlertRow & { scope: string }>();
  /** Unidade do recebimento (a do banco é copiada pelo gatilho). */
  private readonly receiptUnits = new Map<string, string | null>();

  constructor(private readonly options: { newId?: () => string; now?: () => Date } = {}) {}

  setSupplierTerms(scope: PurchaseScope, partyId: string, days: number | null): this {
    this.terms.set(`${scopeKey(scope)}\u0000${partyId}`, days);
    return this;
  }

  addProduct(scope: PurchaseScope, productId: string, name: string): this {
    this.products.set(`${scopeKey(scope)}\u0000${productId}`, { name, last: null });
    return this;
  }

  setReceiptUnit(receiptId: string, businessUnitId: string | null): this {
    this.receiptUnits.set(receiptId, businessUnitId);
    return this;
  }

  /** O que está gravado (para o teste conferir). */
  product(scope: PurchaseScope, productId: string): MemoryProduct | null {
    const row = this.products.get(`${scopeKey(scope)}\u0000${productId}`);
    return row ? structuredClone(row) : null;
  }

  async supplierTermsDays(_tx: unknown, scope: PurchaseScope, partyId: string): Promise<number | null> {
    return this.terms.get(`${scopeKey(scope)}\u0000${partyId}`) ?? null;
  }

  async lockLastPurchases(tx: unknown, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, LastPurchase | null>> {
    return this.lastPurchases(tx, scope, productIds);
  }

  async lastPurchases(_tx: unknown, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, LastPurchase | null>> {
    const map = new Map<string, LastPurchase | null>();
    for (const id of [...productIds].sort()) {
      const row = this.products.get(`${scopeKey(scope)}\u0000${id}`);
      if (row) map.set(id, row.last ? { ...row.last } : null);
    }
    return map;
  }

  async setLastPurchase(_tx: unknown, scope: PurchaseScope, input: { productId: string; receiptId: string; receiptCreatedAt: string; costCents: number }): Promise<boolean> {
    const row = this.products.get(`${scopeKey(scope)}\u0000${input.productId}`);
    if (!row) return false;
    if (row.last && Date.parse(row.last.at) >= Date.parse(input.receiptCreatedAt)) return false;
    row.last = { costCents: input.costCents, at: new Date(input.receiptCreatedAt).toISOString(), receiptId: input.receiptId };
    return true;
  }

  async insertCostAlert(_tx: unknown, scope: PurchaseScope, alert: Omit<PurchaseCostAlertRow, 'createdAt' | 'productName' | 'businessUnitId'> & { createdBy: string }): Promise<boolean> {
    const key = `${scopeKey(scope)}\u0000${alert.receiptId}\u0000${alert.productId}`;
    if (this.alerts.has(key)) return false;
    const product = this.products.get(`${scopeKey(scope)}\u0000${alert.productId}`);
    this.alerts.set(key, {
      id: alert.id || (this.options.newId ?? randomUUID)(), productId: alert.productId, productName: product?.name ?? '', receiptId: alert.receiptId,
      businessUnitId: this.receiptUnits.get(alert.receiptId) ?? null, previousCostCents: alert.previousCostCents, newCostCents: alert.newCostCents, increaseBp: alert.increaseBp,
      createdAt: (this.options.now?.() ?? new Date()).toISOString(), scope: scopeKey(scope),
    });
    return true;
  }

  /** O mesmo recorte da lista e da contagem (empresa e unidade). */
  private visibleAlerts(scope: PurchaseScope, visibleBusinessUnitIds: readonly string[] | 'all') {
    return [...this.alerts.values()].filter((row) => row.scope === scopeKey(scope)
      && (visibleBusinessUnitIds === 'all' || row.businessUnitId === null || visibleBusinessUnitIds.includes(row.businessUnitId)));
  }

  async countCostAlerts(_tx: unknown, scope: PurchaseScope, query: { visibleBusinessUnitIds: readonly string[] | 'all' }): Promise<number> {
    return this.visibleAlerts(scope, query.visibleBusinessUnitIds).length;
  }

  async listCostAlerts(_tx: unknown, scope: PurchaseScope, query: { visibleBusinessUnitIds: readonly string[] | 'all'; limit: number }): Promise<PurchaseCostAlertRow[]> {
    return this.visibleAlerts(scope, query.visibleBusinessUnitIds)
      .sort((left, right) => (right.createdAt < left.createdAt ? -1 : right.createdAt > left.createdAt ? 1 : right.id < left.id ? -1 : right.id > left.id ? 1 : 0))
      .slice(0, query.limit)
      .map(({ scope: _scope, ...row }) => ({ ...row }));
  }
}
