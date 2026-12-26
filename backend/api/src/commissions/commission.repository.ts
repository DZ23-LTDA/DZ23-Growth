import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import { toCents } from '../../../shared/src/money.js';
import { DEFAULT_COMMISSION_TAX_BASE } from '../../../shared/src/price-tax.js';
import { PostgresPriceCompositionRepository } from '../fiscal/price-composition/composition.repository.js';
import { DrizzlePricingRepository, centsToDecimal } from '../pricing/index.js';
import { postgresLedgerCommissionPayables } from './ledger-commission-payables.adapter.js';
import { CommissionError } from './commission.types.js';
import { readPosMirrorMarker } from './pos-commission.bridge.js';

import type { SalesDocument } from '../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CommissionRule, Salesperson } from '../pricing/index.js';
import type { CommissionPayablesPort } from './commission-payables.port.js';
import type {
  CommissionEntry,
  CommissionEntryDraft,
  CommissionEntryStatus,
  CommissionPayout,
  CommissionPayoutLine,
  CommissionPayoutStatus,
  CommissionSaleTaxes,
  CommissionScope,
} from './commission.types.js';

/**
 * F2-C6: armazenamento das comissões. Escritas rodam na transação de quem chama (`Tx`, já no
 * escopo da empresa: a da venda, na porta; a do pagamento, na API). Leituras sem `tx` abrem a
 * própria transação de escopo. O mesmo contrato tem versão em memória (app de teste).
 */
export interface CommissionListQuery {
  salespersonId?: string;
  /** "Só as suas": só entradas destes donos (lista vazia = nada). */
  ownerIds?: readonly string[];
  /** Período pela data de emissão da venda (inclusivo). */
  from?: string;
  to?: string;
  status?: CommissionEntryStatus;
}

export type CommissionPageQuery = CommissionListQuery & { page: number; pageSize: number };

export type NewCommissionPayout = Omit<CommissionPayout, 'createdAt' | 'updatedAt' | 'entryCount'>;

export interface CommissionEntryChange { id: string; status: CommissionEntryStatus; paidCents: number }

export interface CommissionRepository<Tx = DatabaseTransaction> {
  /** Grava as entradas; a que já existe (mesma linha da venda e tipo) fica como está. */
  insertEntries(tx: Tx, scope: CommissionScope, drafts: readonly CommissionEntryDraft[], actorId: string): Promise<void>;
  /** Entradas da venda, travadas (`FOR UPDATE`) até o fim da transação. */
  lockSaleEntries(tx: Tx, scope: CommissionScope, saleId: string): Promise<CommissionEntry[]>;
  updateEntries(tx: Tx, scope: CommissionScope, changes: readonly CommissionEntryChange[], actorId: string): Promise<void>;
  page(scope: CommissionScope, query: CommissionPageQuery): Promise<{ items: CommissionEntry[]; total: number }>;
  all(scope: CommissionScope, query: CommissionListQuery): Promise<CommissionEntry[]>;
  /** Serializa os pagamentos de um vendedor (trava até o fim da transação). */
  lockSalesperson(tx: Tx, scope: CommissionScope, salespersonId: string): Promise<void>;
  /**
   * Pendentes do vendedor, travadas: comissões `prevista` vendidas no período e todo estorno
   * `prevista` (o estorno abate no próximo pagamento, qualquer que seja a data da venda).
   */
  lockPayable(tx: Tx, scope: CommissionScope, input: { salespersonId: string; from: string; to: string }): Promise<CommissionEntry[]>;
  lockEntries(tx: Tx, scope: CommissionScope, ids: readonly string[]): Promise<CommissionEntry[]>;
  findPayoutByKey(tx: Tx, scope: CommissionScope, idempotencyKey: string): Promise<CommissionPayout | null>;
  lockPayout(tx: Tx, scope: CommissionScope, id: string): Promise<CommissionPayout | null>;
  createPayout(tx: Tx, scope: CommissionScope, payout: NewCommissionPayout, lines: readonly CommissionPayoutLine[], actorId: string): Promise<CommissionPayout>;
  payoutLines(tx: Tx, scope: CommissionScope, payoutId: string): Promise<CommissionPayoutLine[]>;
  setPayoutStatus(tx: Tx, scope: CommissionScope, id: string, status: CommissionPayoutStatus, actorId: string): Promise<CommissionPayout>;
}

/** O que a comissão lê de outros domínios (preços da C1 e catálogo da B2). */
export interface CommissionDirectory<Tx = DatabaseTransaction> {
  salesperson(scope: CommissionScope, id: string, tx?: Tx): Promise<Salesperson | null>;
  salespeople(scope: CommissionScope): Promise<Salesperson[]>;
  rules(scope: CommissionScope, tx?: Tx): Promise<CommissionRule[]>;
  categoriesOf(scope: CommissionScope, itemIds: readonly string[], tx?: Tx): Promise<Map<string, string>>;
  /** R27 (D3): a escolha da empresa e a separação gravada da venda. `null`: vale o preço combinado e nada mais é lido. */
  saleTaxesOf(scope: CommissionScope, sale: Pick<SalesDocument, 'id' | 'origin' | 'internalNotes'>, tx: Tx): Promise<CommissionSaleTaxes | null>;
}

/** Unidade de trabalho: o mesmo contrato para o Postgres e para a memória. */
export interface CommissionStore<Tx = DatabaseTransaction> {
  readonly repository: CommissionRepository<Tx>;
  readonly directory: CommissionDirectory<Tx>;
  readonly payables: CommissionPayablesPort<Tx>;
  /** Abre a transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, auditoria junto. */
  transaction<T>(scope: CommissionScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** A transação do Postgres para a trilha gravar junto; na memória, nenhuma. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** A empresa da transação recebida pela porta (a venda não carrega o escopo). */
  scopeOf(tx: Tx): Promise<CommissionScope>;
}

export function drizzleCommissionStore(database: DatabaseService): CommissionStore<DatabaseTransaction> {
  return {
    repository: new DrizzleCommissionRepository(database),
    directory: new DrizzleCommissionDirectory(database),
    // F3-C2/C5: o título a pagar da comissão mora no razão (o adaptador antigo, em JSON, saiu no corte).
    payables: postgresLedgerCommissionPayables(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    scopeOf: async (tx) => {
      const result = await tx.execute(sql`
        SELECT pg_catalog.current_setting('dz23.tenant_id', true) AS tenant_id,
               pg_catalog.current_setting('dz23.company_id', true) AS company_id
      `);
      const row = result.rows[0] ?? {};
      const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id : '';
      const companyId = typeof row.company_id === 'string' ? row.company_id : '';
      // Falha fechada: a porta só roda dentro de withTenantScope.
      if (!tenantId || !companyId) throw new Error('COMMISSION_TRANSACTION_WITHOUT_SCOPE');
      return { tenantId, companyId };
    },
  };
}

const ENTRY_COLUMNS = sql.raw(`id::text AS id, sale_id::text AS sale_id, sale_number, sale_issue_date::text AS sale_issue_date,
  sale_item_id::text AS sale_item_id, item_id::text AS item_id, salesperson_id::text AS salesperson_id, rule_id::text AS rule_id,
  kind, base_mode, base::text AS base, percent_bp, amount::text AS amount, paid::text AS paid, status, owner_id,
  reversed_entry_id::text AS reversed_entry_id, tax_base, created_at, updated_at`);

const PAYOUT_COLUMNS = sql.raw(`p.id::text AS id, p.salesperson_id::text AS salesperson_id, p.period_from::text AS period_from,
  p.period_to::text AS period_to, p.due_date::text AS due_date, p.total::text AS total, p.payable_record_id::text AS payable_record_id,
  p.status, p.idempotency_key, p.owner_id, p.created_at, p.updated_at,
  (SELECT pg_catalog.count(*)::integer FROM public.commission_payout_lines l
    WHERE l.tenant_id = p.tenant_id AND l.company_id = p.company_id AND l.payout_id = p.id) AS entry_count`);

type Row = Record<string, unknown>;

export class DrizzleCommissionRepository implements CommissionRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  async insertEntries(tx: DatabaseTransaction, scope: CommissionScope, drafts: readonly CommissionEntryDraft[], actorId: string): Promise<void> {
    for (const draft of drafts) {
      await tx.execute(sql`
        INSERT INTO public.commission_entries (
          tenant_id, company_id, sale_id, sale_number, sale_issue_date, sale_item_id, item_id, salesperson_id, rule_id,
          kind, base_mode, base, percent_bp, amount, paid, status, owner_id, reversed_entry_id, tax_base, created_by, updated_by
        ) VALUES (
          ${scope.tenantId}, ${scope.companyId}, ${draft.saleId}::uuid, ${draft.saleNumber}, ${draft.saleIssueDate}::date,
          ${draft.saleItemId}::uuid, ${draft.itemId}::uuid, ${draft.salespersonId}::uuid, ${draft.ruleId}::uuid,
          ${draft.kind}, ${draft.baseMode}, ${centsToDecimal(draft.baseCents)}::numeric, ${draft.percentBp},
          ${centsToDecimal(draft.amountCents)}::numeric, 0, 'prevista', ${draft.ownerId}, ${draft.reversedEntryId}::uuid,
          ${draft.taxBase ?? DEFAULT_COMMISSION_TAX_BASE}, ${actorId}, ${actorId}
        )
        ON CONFLICT ON CONSTRAINT commission_entries_sale_item_kind_key DO NOTHING
      `);
    }
  }

  async lockSaleEntries(tx: DatabaseTransaction, scope: CommissionScope, saleId: string): Promise<CommissionEntry[]> {
    const result = await tx.execute(sql`
      SELECT ${ENTRY_COLUMNS} FROM public.commission_entries
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sale_id = ${saleId}::uuid
      ORDER BY created_at, id
      FOR UPDATE
    `);
    return result.rows.map(entryFromRow);
  }

  async updateEntries(tx: DatabaseTransaction, scope: CommissionScope, changes: readonly CommissionEntryChange[], actorId: string): Promise<void> {
    for (const change of changes) {
      await tx.execute(sql`
        UPDATE public.commission_entries
        SET status = ${change.status}, paid = ${centsToDecimal(change.paidCents)}::numeric, updated_at = pg_catalog.now(), updated_by = ${actorId}
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${change.id}::uuid
      `);
    }
  }

  async page(scope: CommissionScope, query: CommissionPageQuery): Promise<{ items: CommissionEntry[]; total: number }> {
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return { items: [], total: 0 };
    return this.database.withTenantScope(scope, async (tx) => {
      const where = listConditions(scope, query);
      const count = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS total FROM public.commission_entries WHERE ${where}`);
      const result = await tx.execute(sql`
        SELECT ${ENTRY_COLUMNS} FROM public.commission_entries WHERE ${where}
        ORDER BY sale_issue_date DESC, sale_number DESC, kind, created_at, id
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}
      `);
      return { items: result.rows.map(entryFromRow), total: Number(count.rows[0]?.total ?? 0) };
    });
  }

  async all(scope: CommissionScope, query: CommissionListQuery): Promise<CommissionEntry[]> {
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return [];
    return this.database.withTenantScope(scope, async (tx) => {
      const result = await tx.execute(sql`
        SELECT ${ENTRY_COLUMNS} FROM public.commission_entries WHERE ${listConditions(scope, query)}
        ORDER BY sale_issue_date, sale_number, kind, created_at, id
      `);
      return result.rows.map(entryFromRow);
    });
  }

  async lockSalesperson(tx: DatabaseTransaction, scope: CommissionScope, salespersonId: string): Promise<void> {
    const key = `dz23:commission-payout:${scope.tenantId}:${scope.companyId}:${salespersonId}`;
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`);
  }

  async lockPayable(tx: DatabaseTransaction, scope: CommissionScope, input: { salespersonId: string; from: string; to: string }): Promise<CommissionEntry[]> {
    const result = await tx.execute(sql`
      SELECT ${ENTRY_COLUMNS} FROM public.commission_entries
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND salesperson_id = ${input.salespersonId}::uuid
        AND status = 'prevista'
        AND (kind = 'estorno' OR (sale_issue_date >= ${input.from}::date AND sale_issue_date <= ${input.to}::date))
      ORDER BY sale_issue_date, sale_number, kind, created_at, id
      FOR UPDATE
    `);
    return result.rows.map(entryFromRow);
  }

  async lockEntries(tx: DatabaseTransaction, scope: CommissionScope, ids: readonly string[]): Promise<CommissionEntry[]> {
    if (ids.length === 0) return [];
    const result = await tx.execute(sql`
      SELECT ${ENTRY_COLUMNS} FROM public.commission_entries
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY (${sql.param([...ids])}::uuid[])
      ORDER BY created_at, id
      FOR UPDATE
    `);
    return result.rows.map(entryFromRow);
  }

  async findPayoutByKey(tx: DatabaseTransaction, scope: CommissionScope, idempotencyKey: string): Promise<CommissionPayout | null> {
    const result = await tx.execute(sql`
      SELECT ${PAYOUT_COLUMNS} FROM public.commission_payouts p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.idempotency_key = ${idempotencyKey}
    `);
    return result.rows[0] ? payoutFromRow(result.rows[0]) : null;
  }

  async lockPayout(tx: DatabaseTransaction, scope: CommissionScope, id: string): Promise<CommissionPayout | null> {
    const result = await tx.execute(sql`
      SELECT ${PAYOUT_COLUMNS} FROM public.commission_payouts p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${id}::uuid
      FOR UPDATE
    `);
    return result.rows[0] ? payoutFromRow(result.rows[0]) : null;
  }

  async createPayout(tx: DatabaseTransaction, scope: CommissionScope, payout: NewCommissionPayout, lines: readonly CommissionPayoutLine[], actorId: string): Promise<CommissionPayout> {
    await tx.execute(sql`
      INSERT INTO public.commission_payouts (
        id, tenant_id, company_id, salesperson_id, period_from, period_to, due_date, total, payable_record_id,
        status, idempotency_key, owner_id, created_by, updated_by
      ) VALUES (
        ${payout.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${payout.salespersonId}::uuid, ${payout.periodFrom}::date,
        ${payout.periodTo}::date, ${payout.dueDate}::date, ${centsToDecimal(payout.totalCents)}::numeric, ${payout.payableRecordId}::uuid,
        ${payout.status}, ${payout.idempotencyKey}, ${payout.ownerId}, ${actorId}, ${actorId}
      )
    `);
    for (const line of lines) {
      await tx.execute(sql`
        INSERT INTO public.commission_payout_lines (tenant_id, company_id, payout_id, entry_id, amount, created_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${payout.id}::uuid, ${line.entryId}::uuid, ${centsToDecimal(line.amountCents)}::numeric, ${actorId})
      `);
    }
    const created = await this.lockPayout(tx, scope, payout.id);
    if (!created) throw new CommissionError('COMMISSION_PAYOUT_NOT_FOUND');
    return created;
  }

  async payoutLines(tx: DatabaseTransaction, scope: CommissionScope, payoutId: string): Promise<CommissionPayoutLine[]> {
    const result = await tx.execute(sql`
      SELECT entry_id::text AS entry_id, amount::text AS amount FROM public.commission_payout_lines
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND payout_id = ${payoutId}::uuid
      ORDER BY created_at, id
    `);
    return result.rows.map((row) => ({ entryId: String(row.entry_id), amountCents: toCents(String(row.amount)) }));
  }

  async setPayoutStatus(tx: DatabaseTransaction, scope: CommissionScope, id: string, status: CommissionPayoutStatus, actorId: string): Promise<CommissionPayout> {
    await tx.execute(sql`
      UPDATE public.commission_payouts SET status = ${status}, updated_at = pg_catalog.now(), updated_by = ${actorId}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
    `);
    const updated = await this.lockPayout(tx, scope, id);
    if (!updated) throw new CommissionError('COMMISSION_PAYOUT_NOT_FOUND');
    return updated;
  }
}

/** Vendedores e regras pelo repositório da C1; categoria do item direto do catálogo (B2). */
export class DrizzleCommissionDirectory implements CommissionDirectory<DatabaseTransaction> {
  private readonly pricing: DrizzlePricingRepository;
  private readonly compositions = new PostgresPriceCompositionRepository();

  constructor(private readonly database: DatabaseService) {
    this.pricing = new DrizzlePricingRepository(database);
  }

  salesperson(scope: CommissionScope, id: string, tx?: DatabaseTransaction): Promise<Salesperson | null> {
    return this.pricing.getSalesperson(scope, id, tx);
  }

  salespeople(scope: CommissionScope): Promise<Salesperson[]> {
    return this.pricing.listSalespeople(scope);
  }

  rules(scope: CommissionScope, tx?: DatabaseTransaction): Promise<CommissionRule[]> {
    return this.pricing.listCommissionRules(scope, {}, tx);
  }

  async saleTaxesOf(scope: CommissionScope, sale: Pick<SalesDocument, 'id' | 'origin' | 'internalNotes'>, tx: DatabaseTransaction): Promise<CommissionSaleTaxes | null> {
    const settings = await tx.execute(sql`SELECT commission_tax_base FROM public.sales_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`);
    if (settings.rows[0]?.commission_tax_base !== 'sem_cbs_ibs') return null;
    // A conta da venda do caixa é guardada pela venda do caixa; a das outras, pelo documento.
    const posSaleId = sale.origin === 'pdv' ? readPosMirrorMarker(sale.internalNotes) : null;
    const split = posSaleId
      ? await this.compositions.find(tx, scope, { kind: 'pdv', id: posSaleId })
      : await this.compositions.findForSale(tx, scope, sale.id);
    return { base: 'sem_cbs_ibs', split };
  }

  async categoriesOf(scope: CommissionScope, itemIds: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, string>> {
    if (itemIds.length === 0) return new Map();
    const read = async (t: DatabaseTransaction) => {
      const result = await t.execute(sql`
        SELECT id::text AS id, category_id::text AS category_id FROM public.catalog_items
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
          AND id = ANY (${sql.param([...new Set(itemIds)])}::uuid[]) AND category_id IS NOT NULL
      `);
      return new Map(result.rows.map((row) => [String(row.id), String(row.category_id)]));
    };
    return tx ? read(tx) : this.database.withTenantScope(scope, read);
  }
}

function listConditions(scope: CommissionScope, query: CommissionListQuery): SQL {
  const conditions: SQL[] = [sql`tenant_id = ${scope.tenantId}`, sql`company_id = ${scope.companyId}`];
  if (query.salespersonId !== undefined) conditions.push(sql`salesperson_id = ${query.salespersonId}::uuid`);
  if (query.ownerIds !== undefined) conditions.push(sql`owner_id = ANY (${sql.param([...query.ownerIds])}::text[])`);
  if (query.from !== undefined) conditions.push(sql`sale_issue_date >= ${query.from}::date`);
  if (query.to !== undefined) conditions.push(sql`sale_issue_date <= ${query.to}::date`);
  if (query.status !== undefined) conditions.push(sql`status = ${query.status}`);
  return sql.join(conditions, sql` AND `);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function entryFromRow(row: Row): CommissionEntry {
  return {
    id: text(row.id),
    saleId: text(row.sale_id),
    saleNumber: Number(row.sale_number),
    saleIssueDate: text(row.sale_issue_date),
    saleItemId: text(row.sale_item_id),
    itemId: text(row.item_id),
    salespersonId: text(row.salesperson_id),
    ruleId: row.rule_id === null || row.rule_id === undefined ? null : text(row.rule_id),
    kind: text(row.kind) as CommissionEntry['kind'],
    baseMode: text(row.base_mode) as CommissionEntry['baseMode'],
    baseCents: toCents(text(row.base)),
    percentBp: Number(row.percent_bp),
    amountCents: toCents(text(row.amount)),
    paidCents: toCents(text(row.paid)),
    status: text(row.status) as CommissionEntry['status'],
    ownerId: text(row.owner_id),
    reversedEntryId: row.reversed_entry_id === null || row.reversed_entry_id === undefined ? null : text(row.reversed_entry_id),
    ...(row.tax_base === 'sem_cbs_ibs' ? { taxBase: row.tax_base } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function payoutFromRow(row: Row): CommissionPayout {
  return {
    id: text(row.id),
    salespersonId: text(row.salesperson_id),
    periodFrom: text(row.period_from),
    periodTo: text(row.period_to),
    dueDate: text(row.due_date),
    totalCents: toCents(text(row.total)),
    payableRecordId: text(row.payable_record_id),
    status: text(row.status) as CommissionPayout['status'],
    idempotencyKey: text(row.idempotency_key),
    ownerId: text(row.owner_id),
    entryCount: Number(row.entry_count ?? 0),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}
