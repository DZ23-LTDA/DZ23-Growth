import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { postgresPurchaseCredits } from '../../reports/library/purchase-credits.reader.js';
import { postgresSalesTaxes } from '../../reports/library/sales-taxes.reader.js';
import { CATEGORY_GROUP, CATEGORY_GROUP_JOIN } from './category-group.sql.js';
import { DEFAULT_DRE_LAYOUT_NAME, DEFAULT_DRE_LINES, DRE_DEFAULTS_ACTOR, defaultDreLayoutId, defaultDreLineId } from './default-layout.js';
import { DRE_GROUPS, DreError, isResultGroup } from './dre.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { FinanceSetupRepository } from '../setup/setup.repository.js';
import type {
  DreAggregateQuery,
  DreAggregateRow,
  DreCategoryInfo,
  DreClosedLayout,
  DreErrorCode,
  DreFormula,
  DreGroup,
  DreLayout,
  DreLine,
  DreLineDraft,
  DreLineKind,
  DreTaxFacts,
  FinanceScope,
} from './dre.types.js';

/**
 * F3-B7: leitura do razão para o DRE e gravação dos modelos (layouts) de DRE.
 *
 * - `aggregate`: Σ das linhas do razão por (categoria, mês) na base e no período pedidos, só com
 *   categoria (transferência fica fora), só do que a pessoa enxerga, e — numa consulta à parte, sem o
 *   layout — a Σ nas categorias de resultado (`ledgerResultCents`, base da conferência).
 * - Visibilidade (falha fechada): centro de custo restrito → só linhas com centro visível E, quando a
 *   linha é de um título, TODO o rateio do título em centros visíveis (sem centro = fora); conta
 *   restrita (só no caixa) → só linhas de contas visíveis.
 * - Layouts: o modelo e as linhas, trocadas por inteiro a cada edição (apaga e insere na mesma
 *   transação). Postgres com RLS (dz23_app na empresa da sessão) e a memória com as mesmas regras.
 */
export interface DreRepository<Tx = DatabaseTransaction> {
  aggregate(tx: Tx, scope: FinanceScope, query: DreAggregateQuery): Promise<{ rows: DreAggregateRow[]; ledgerResultCents: number }>;
  /** ICMS, PIS e Cofins das notas de venda (menos os das devoluções) e o crédito das compras, por mês desde `since`: a empresa inteira. `salesWithoutNote` é só de `from` em diante. */
  salesTaxes(tx: Tx, scope: FinanceScope, period: { since: string; from: string; to: string }, units: 'all' | readonly string[]): Promise<DreTaxFacts>;
  categories(tx: Tx, scope: FinanceScope): Promise<DreCategoryInfo[]>;
  listLayouts(tx: Tx, scope: FinanceScope): Promise<DreLayout[]>;
  findLayout(tx: Tx, scope: FinanceScope, id: string): Promise<DreLayout | null>;
  /** As versões guardadas para os meses fechados: do modelo pedido ou, sem ele, do que era o padrão da empresa. O banco as grava sozinho. */
  closedLayouts(tx: Tx, scope: FinanceScope, layoutId?: string): Promise<DreClosedLayout[]>;
  insertLayout(tx: Tx, scope: FinanceScope, layout: NewDreLayout, actorId: string): Promise<void>;
  updateLayout(tx: Tx, scope: FinanceScope, id: string, patch: DreLayoutPatch, actorId: string): Promise<void>;
  /** Apaga o modelo e as linhas. `false` quando não existe nesta empresa. */
  deleteLayout(tx: Tx, scope: FinanceScope, id: string): Promise<boolean>;
}

export interface NewDreLayout { id: string; name: string; isDefault: boolean; lines: readonly DreLineDraft[] }
export interface DreLayoutPatch { name?: string; isDefault?: boolean; lines?: readonly DreLineDraft[] }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isDreUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const lower = (value: string) => value.toLowerCase();
const previousDay = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
/** Vetor de uuid como literal do Postgres; só ids validados entram (o resto é descartado: falha fechada). */
const uuidArray = (ids: readonly string[]) => `{${ids.filter(isDreUuid).map(lower).join(',')}}`;
const groupArray = (groups: readonly DreGroup[]) => `{${groups.filter((group) => (DRE_GROUPS as readonly string[]).includes(group)).join(',')}}`;

/* ------------------------------------------------------------------------------------------------
 * Erros do banco → domínio
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const HINTS: Record<string, DreErrorCode> = {
  DZ23_DRE_LAYOUT_DEFAULT_LOCKED: 'DRE_LAYOUT_DEFAULT_LOCKED',
  DZ23_DRE_LAYOUT_DEFAULT_REQUIRED: 'DRE_LAYOUT_DEFAULT_REQUIRED',
  DZ23_DRE_LAYOUT_CATEGORY_UNKNOWN: 'DRE_LAYOUT_CATEGORY_UNKNOWN',
  DZ23_DRE_LAYOUT_FORMULA_INVALID: 'DRE_LAYOUT_INVALID',
};
const CONSTRAINTS: Record<string, DreErrorCode> = {
  fin_dre_layouts_name_key: 'DRE_LAYOUT_NAME_DUPLICATE',
  fin_dre_layouts_default_key: 'DRE_LAYOUT_DEFAULT_REQUIRED',
  fin_dre_lines_layout_key_key: 'DRE_LAYOUT_INVALID',
};

/** Recusa do banco (corrida com outra pessoa ou gravação fora do serviço) → erro do domínio. */
export function translateDreError(error: unknown): unknown {
  if (error instanceof DreError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINTS[failure.constraint]) return new DreError(CONSTRAINTS[failure.constraint]!);
  if (failure.hint && HINTS[failure.hint]) return new DreError(HINTS[failure.hint]!);
  return error;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type LayoutRow = { id: string; name: string; is_default: boolean; created_at: Date | string; updated_at: Date | string; created_by: string; updated_by: string | null };
type LineRow = {
  id: string; layout_id: string; position: number; key: string; label: string; kind: DreLineKind; dre_groups: string[] | null;
  category_ids: string[] | null; formula: DreFormula | null; show_percent: boolean;
};

const toFormula = (formula: DreFormula | null): DreFormula | null =>
  (formula ? { op: 'soma', terms: formula.terms.map((term) => ({ key: term.key, sign: term.sign === -1 ? -1 : 1 })) } : null);

function toLine(row: LineRow): DreLine {
  return {
    id: row.id,
    position: Number(row.position),
    key: row.key,
    label: row.label,
    kind: row.kind,
    dreGroups: row.dre_groups ? (row.dre_groups as DreGroup[]) : null,
    categoryIds: row.category_ids ? row.category_ids.map(lower) : null,
    formula: toFormula(row.formula),
    showPercent: row.show_percent,
  };
}

function toLayout(row: LayoutRow, lines: readonly LineRow[]): DreLayout {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.is_default,
    lines: lines.filter((line) => line.layout_id === row.id).map(toLine).sort((left, right) => left.position - right.position),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function safeCents(value: string | number | null | undefined): number {
  const cents = Number(value ?? 0);
  if (!Number.isSafeInteger(cents)) throw new Error('DRE_LEDGER_SUM_OUT_OF_RANGE');
  return cents;
}

/** Condições de visibilidade sobre `e` (linha do razão). */
function visibilityConditions(query: DreAggregateQuery): SQL[] {
  const conditions: SQL[] = [];
  const centers = query.visibility.costCenterIds;
  if (centers !== 'all') {
    const list = uuidArray(centers);
    conditions.push(sql`e.cost_center_id = ANY (${list}::uuid[])`);
    conditions.push(sql`(e.document_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
      WHERE a.tenant_id = e.tenant_id AND a.company_id = e.company_id AND a.document_id = e.document_id
        AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${list}::uuid[])))))`);
  }
  if (query.costCenterIds !== undefined) conditions.push(sql`e.cost_center_id = ANY (${uuidArray(query.costCenterIds)}::uuid[])`);
  if (query.basis === 'caixa' && query.visibility.bankAccountIds !== 'all') {
    conditions.push(sql`e.bank_account_id = ANY (${uuidArray(query.visibility.bankAccountIds)}::uuid[])`);
  }
  return conditions;
}

export class DrizzleDreRepository implements DreRepository<DatabaseTransaction> {
  async aggregate(tx: DatabaseTransaction, scope: FinanceScope, query: DreAggregateQuery): Promise<{ rows: DreAggregateRow[]; ledgerResultCents: number }> {
    const where = sql.join([
      sql`e.tenant_id = ${scope.tenantId}`,
      sql`e.company_id = ${scope.companyId}`,
      sql`e.basis = ${query.basis}`,
      sql`e.entry_date BETWEEN ${query.fromDate}::date AND ${query.toDate}::date`,
      sql`e.category_id IS NOT NULL`,
      ...visibilityConditions(query),
    ], sql` AND `);
    const grouped = await tx.execute(sql`
      SELECT e.category_id::text AS category_id, e.competence AS month, ${CATEGORY_GROUP} AS dre_group, SUM(e.amount_cents)::text AS amount
        FROM public.fin_ledger_entries AS e
        JOIN public.fin_categories AS c ON c.tenant_id = e.tenant_id AND c.company_id = e.company_id AND c.id = e.category_id
        ${CATEGORY_GROUP_JOIN}
       WHERE ${where}
       GROUP BY e.category_id, e.competence, ${CATEGORY_GROUP}
       ORDER BY e.competence, e.category_id`);
    // Conferência: a mesma seleção, somada direto pelo grupo da categoria (sem o layout).
    const result = await tx.execute(sql`
      SELECT COALESCE(SUM(e.amount_cents), 0)::text AS amount
        FROM public.fin_ledger_entries AS e
        JOIN public.fin_categories AS c ON c.tenant_id = e.tenant_id AND c.company_id = e.company_id AND c.id = e.category_id
        ${CATEGORY_GROUP_JOIN}
       WHERE ${where} AND NOT (${CATEGORY_GROUP} = ANY (ARRAY['investimentos', 'retiradas', 'tributos_cobrados']::text[]))`);
    const rows = (grouped.rows as Array<{ category_id: string; month: string; dre_group: DreGroup; amount: string }>)
      .map((row) => ({ categoryId: row.category_id, month: row.month, dreGroup: row.dre_group, amountCents: safeCents(row.amount) }))
      .filter((row) => row.amountCents !== 0);
    return { rows, ledgerResultCents: safeCents((result.rows[0] as { amount?: string } | undefined)?.amount) };
  }

  async salesTaxes(tx: DatabaseTransaction, scope: FinanceScope, { since, from, to }: { since: string; from: string; to: string }, units: 'all' | readonly string[]): Promise<DreTaxFacts> {
    const { months, salesWithoutNote } = await postgresSalesTaxes(tx, scope, { from, to }, units);
    const earlier = since < from ? (await postgresSalesTaxes(tx, scope, { from: since, to: previousDay(from) })).months : [];
    return { months: [...earlier, ...months], purchaseCredits: await postgresPurchaseCredits(tx, scope, { from: since, to }), salesWithoutNote };
  }

  async categories(tx: DatabaseTransaction, scope: FinanceScope): Promise<DreCategoryInfo[]> {
    const result = await tx.execute(sql`
      SELECT c.id::text AS id, c.name, c.kind, c.dre_group
        FROM public.fin_categories AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
       ORDER BY c.position, c.name, c.id`);
    return (result.rows as Array<{ id: string; name: string; kind: 'receita' | 'despesa'; dre_group: DreGroup }>)
      .map((row) => ({ id: row.id, name: row.name, kind: row.kind, dreGroup: row.dre_group }));
  }

  async listLayouts(tx: DatabaseTransaction, scope: FinanceScope): Promise<DreLayout[]> {
    const layouts = await tx.execute(sql`
      SELECT l.id::text AS id, l.name, l.is_default, l.created_at, l.updated_at, l.created_by, l.updated_by
        FROM public.fin_dre_layouts AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId}
       ORDER BY l.is_default DESC, pg_catalog.lower(l.name), l.id`);
    const lines = await this.lines(tx, scope);
    return (layouts.rows as LayoutRow[]).map((row) => toLayout(row, lines));
  }

  async findLayout(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<DreLayout | null> {
    if (!isDreUuid(id)) return null;
    const layouts = await tx.execute(sql`
      SELECT l.id::text AS id, l.name, l.is_default, l.created_at, l.updated_at, l.created_by, l.updated_by
        FROM public.fin_dre_layouts AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.id = ${lower(id)}::uuid`);
    const row = layouts.rows[0] as LayoutRow | undefined;
    if (!row) return null;
    return toLayout(row, await this.lines(tx, scope, row.id));
  }

  async closedLayouts(tx: DatabaseTransaction, scope: FinanceScope, layoutId?: string): Promise<DreClosedLayout[]> {
    const result = await tx.execute(sql`
      SELECT h.after_month, h.through_month, h.lines
        FROM public.fin_dre_closed_layouts AS h
       WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId}
         AND ${layoutId === undefined ? sql`h.was_default` : sql`NOT h.was_default AND h.layout_id = ${lower(layoutId)}::uuid`}
       ORDER BY h.through_month`);
    return (result.rows as Array<{ after_month: string; through_month: string; lines: DreLineDraft[] }>)
      .map((row) => ({ afterMonth: row.after_month, throughMonth: row.through_month, lines: row.lines.map((line) => ({ ...cloneDraft(line), formula: toFormula(line.formula) })) }));
  }

  async insertLayout(tx: DatabaseTransaction, scope: FinanceScope, layout: NewDreLayout, actorId: string): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.fin_dre_layouts (id, tenant_id, company_id, name, is_default, created_by, updated_by)
      VALUES (${layout.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${layout.name}, ${layout.isDefault}, ${actorId}, ${actorId})`);
    await this.insertLines(tx, scope, layout.id, layout.lines, actorId);
  }

  async updateLayout(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: DreLayoutPatch, actorId: string): Promise<void> {
    if (patch.isDefault === true) {
      // Um padrão por empresa: desmarca o atual ANTES de marcar o novo (o índice único não é adiado).
      await tx.execute(sql`
        UPDATE public.fin_dre_layouts SET is_default = false, updated_by = ${actorId}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND is_default AND id <> ${id}::uuid`);
    }
    await tx.execute(sql`
      UPDATE public.fin_dre_layouts
         SET name = COALESCE(${patch.name ?? null}::text, name),
             is_default = COALESCE(${patch.isDefault ?? null}::boolean, is_default),
             updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid`);
    if (patch.lines) {
      await tx.execute(sql`
        DELETE FROM public.fin_dre_lines WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND layout_id = ${id}::uuid`);
      await this.insertLines(tx, scope, id, patch.lines, actorId);
    }
  }

  async deleteLayout(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<boolean> {
    if (!isDreUuid(id)) return false;
    const result = await tx.execute(sql`
      DELETE FROM public.fin_dre_layouts WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${lower(id)}::uuid
      RETURNING id`);
    return result.rows.length > 0;
  }

  private async lines(tx: DatabaseTransaction, scope: FinanceScope, layoutId?: string): Promise<LineRow[]> {
    const result = await tx.execute(sql`
      SELECT d.id::text AS id, d.layout_id::text AS layout_id, d.position, d.key, d.label, d.kind, d.dre_groups,
             d.category_ids::text[] AS category_ids, d.formula, d.show_percent
        FROM public.fin_dre_lines AS d
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId}
         ${layoutId ? sql`AND d.layout_id = ${layoutId}::uuid` : sql``}
       ORDER BY d.layout_id, d.position`);
    return result.rows as LineRow[];
  }

  private async insertLines(tx: DatabaseTransaction, scope: FinanceScope, layoutId: string, lines: readonly DreLineDraft[], actorId: string): Promise<void> {
    if (lines.length === 0) return;
    const values = lines.map((line, position) => sql`(
      ${scope.tenantId}, ${scope.companyId}, ${layoutId}::uuid, ${position}, ${line.key}, ${line.label}, ${line.kind},
      ${line.dreGroups ? groupArray(line.dreGroups) : null}::text[], ${line.categoryIds ? uuidArray(line.categoryIds) : null}::uuid[],
      ${line.formula ? JSON.stringify(line.formula) : null}::jsonb, ${line.showPercent}, ${actorId}, ${actorId})`);
    await tx.execute(sql`
      INSERT INTO public.fin_dre_lines (tenant_id, company_id, layout_id, "position", key, label, kind, dre_groups, category_ids, formula, show_percent, created_by, updated_by)
      VALUES ${sql.join(values, sql`, `)}`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste): lê o razão e os cadastros em memória (B1/B2) e guarda os modelos.
 * ---------------------------------------------------------------------------------------------- */

type StoredLayout = Omit<DreLayout, 'lines'> & { lines: DreLine[] };

export class InMemoryDreRepository implements DreRepository<unknown> {
  private readonly layouts = new Map<string, Map<string, StoredLayout>>();
  /** A memória não guarda notas nem compras: o teste diz quanto elas somam. */
  saleTaxes: DreTaxFacts = { months: [], purchaseCredits: [], salesWithoutNote: 0 };

  constructor(private readonly options: { setup: FinanceSetupRepository<unknown>; ledger: FinanceLedgerRepository<unknown>; now?: () => Date }) {}

  async aggregate(tx: unknown, scope: FinanceScope, query: DreAggregateQuery): Promise<{ rows: DreAggregateRow[]; ledgerResultCents: number }> {
    const entries = await this.options.ledger.listEntries(tx, scope, {});
    const categories = new Map((await this.categories(tx, scope)).map((category) => [lower(category.id), category]));
    const centers = query.visibility.costCenterIds === 'all' ? null : new Set(query.visibility.costCenterIds.map(lower));
    const chosen = query.costCenterIds === undefined ? null : new Set(query.costCenterIds.map(lower));
    const accounts = query.basis === 'caixa' && query.visibility.bankAccountIds !== 'all' ? new Set(query.visibility.bankAccountIds.map(lower)) : null;
    const documentVisible = new Map<string, boolean>();
    const sums = new Map<string, DreAggregateRow>();
    let ledgerResultCents = 0;
    for (const entry of entries) {
      if (entry.basis !== query.basis || entry.entryDate < query.fromDate || entry.entryDate > query.toDate || !entry.categoryId) continue;
      const center = entry.costCenterId ? lower(entry.costCenterId) : null;
      if (centers) {
        if (!center || !centers.has(center)) continue;
        if (entry.documentId) {
          const id = lower(entry.documentId);
          if (!documentVisible.has(id)) {
            const document = await this.options.ledger.findDocument(tx, scope, id);
            documentVisible.set(id, Boolean(document) && document!.allocations.every((allocation) => allocation.costCenterId !== null && centers.has(lower(allocation.costCenterId))));
          }
          if (!documentVisible.get(id)) continue;
        }
      }
      if (chosen && (!center || !chosen.has(center))) continue;
      if (accounts && (!entry.bankAccountId || !accounts.has(lower(entry.bankAccountId)))) continue;
      const categoryId = lower(entry.categoryId);
      const key = `${categoryId}|${entry.competence}`;
      const current = sums.get(key) ?? { categoryId, month: entry.competence, amountCents: 0 };
      current.amountCents += entry.amountCents;
      sums.set(key, current);
      const category = categories.get(categoryId);
      if (category && isResultGroup(category.dreGroup)) ledgerResultCents += entry.amountCents;
    }
    const rows = [...sums.values()].filter((row) => row.amountCents !== 0)
      .sort((left, right) => (left.month < right.month ? -1 : left.month > right.month ? 1 : left.categoryId < right.categoryId ? -1 : 1));
    return { rows, ledgerResultCents };
  }

  async salesTaxes(): Promise<DreTaxFacts> {
    return this.saleTaxes;
  }

  async categories(tx: unknown, scope: FinanceScope): Promise<DreCategoryInfo[]> {
    return (await this.options.setup.listCategories(tx, scope)).map((category) => ({ id: category.id, name: category.name, kind: category.kind, dreGroup: category.dreGroup }));
  }

  async listLayouts(_tx: unknown, scope: FinanceScope): Promise<DreLayout[]> {
    return [...this.store(scope).values()]
      .sort((left, right) => Number(right.isDefault) - Number(left.isDefault) || left.name.toLowerCase().localeCompare(right.name.toLowerCase()) || (left.id < right.id ? -1 : 1))
      .map(copy);
  }

  async findLayout(_tx: unknown, scope: FinanceScope, id: string): Promise<DreLayout | null> {
    if (!isDreUuid(id)) return null;
    const found = this.store(scope).get(lower(id));
    return found ? copy(found) : null;
  }

  /** Sem banco não há gatilho que guarde versões: vale o modelo atual (como no grupo da categoria). */
  async closedLayouts(): Promise<DreClosedLayout[]> {
    return [];
  }

  async insertLayout(tx: unknown, scope: FinanceScope, layout: NewDreLayout, actorId: string): Promise<void> {
    const store = this.store(scope);
    if (store.has(lower(layout.id))) throw Object.assign(new Error('duplicate key value violates unique constraint "fin_dre_layouts_pkey"'), { code: '23505', constraint: 'fin_dre_layouts_pkey' });
    this.assertName(store, layout.id, layout.name);
    if (layout.isDefault && [...store.values()].some((other) => other.isDefault)) throw new DreError('DRE_LAYOUT_DEFAULT_REQUIRED');
    if (!layout.isDefault && ![...store.values()].some((other) => other.isDefault)) throw new DreError('DRE_LAYOUT_DEFAULT_REQUIRED');
    const lines = await this.buildLines(tx, scope, layout.lines);
    const now = this.now();
    store.set(lower(layout.id), { id: lower(layout.id), name: layout.name, isDefault: layout.isDefault, lines, createdAt: now, updatedAt: now, createdBy: actorId, updatedBy: actorId });
  }

  async updateLayout(tx: unknown, scope: FinanceScope, id: string, patch: DreLayoutPatch, actorId: string): Promise<void> {
    const store = this.store(scope);
    const current = store.get(lower(id));
    if (!current) return;
    if (patch.name !== undefined) this.assertName(store, current.id, patch.name);
    if (patch.isDefault === false && current.isDefault) throw new DreError('DRE_LAYOUT_DEFAULT_REQUIRED');
    const lines = patch.lines ? await this.buildLines(tx, scope, patch.lines) : current.lines;
    const now = this.now();
    if (patch.isDefault === true) {
      for (const other of store.values()) if (other.id !== current.id && other.isDefault) Object.assign(other, { isDefault: false, updatedAt: now, updatedBy: actorId });
    }
    Object.assign(current, { ...(patch.name === undefined ? {} : { name: patch.name }), ...(patch.isDefault === undefined ? {} : { isDefault: patch.isDefault }),
      lines, updatedAt: now, updatedBy: actorId });
  }

  async deleteLayout(_tx: unknown, scope: FinanceScope, id: string): Promise<boolean> {
    if (!isDreUuid(id)) return false;
    const store = this.store(scope);
    const current = store.get(lower(id));
    if (!current) return false;
    if (current.isDefault) throw new DreError('DRE_LAYOUT_DEFAULT_LOCKED');
    store.delete(current.id);
    return true;
  }

  /** O mesmo que a função de padrões faz no banco: o modelo "DRE padrão" com as linhas do plano. */
  provisionDefault(scope: FinanceScope): void {
    const store = this.store(scope);
    const id = defaultDreLayoutId(scope);
    if (store.has(id) || [...store.values()].some((layout) => layout.isDefault || layout.name.trim().toLowerCase() === DEFAULT_DRE_LAYOUT_NAME.toLowerCase())) return;
    const now = this.now();
    store.set(id, {
      id, name: DEFAULT_DRE_LAYOUT_NAME, isDefault: true, createdAt: now, updatedAt: now, createdBy: DRE_DEFAULTS_ACTOR, updatedBy: null,
      lines: DEFAULT_DRE_LINES.map((line, position) => ({ ...cloneDraft(line), id: defaultDreLineId(scope, line.key), position })),
    });
  }

  private store(scope: FinanceScope): Map<string, StoredLayout> {
    const key = `${scope.tenantId}\u0000${scope.companyId}`;
    let store = this.layouts.get(key);
    if (!store) {
      store = new Map();
      this.layouts.set(key, store);
    }
    return store;
  }

  private assertName(store: Map<string, StoredLayout>, id: string, name: string): void {
    const wanted = name.trim().toLowerCase();
    if ([...store.values()].some((other) => other.id !== lower(id) && other.name.trim().toLowerCase() === wanted)) throw new DreError('DRE_LAYOUT_NAME_DUPLICATE');
  }

  private async buildLines(tx: unknown, scope: FinanceScope, drafts: readonly DreLineDraft[]): Promise<DreLine[]> {
    const known = new Set((await this.categories(tx, scope)).map((category) => lower(category.id)));
    if (drafts.some((line) => (line.categoryIds ?? []).some((id) => !known.has(lower(id))))) throw new DreError('DRE_LAYOUT_CATEGORY_UNKNOWN');
    return drafts.map((line, position) => ({ ...cloneDraft(line), id: randomUUID(), position }));
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
}

function cloneDraft(line: DreLineDraft): DreLineDraft {
  return {
    key: line.key,
    label: line.label,
    kind: line.kind,
    dreGroups: line.dreGroups ? [...line.dreGroups] : null,
    categoryIds: line.categoryIds ? line.categoryIds.map(lower) : null,
    formula: line.formula ? { op: 'soma', terms: line.formula.terms.map((term) => ({ ...term })) } : null,
    showPercent: line.showPercent,
  };
}

function copy(layout: StoredLayout): DreLayout {
  return { ...layout, lines: layout.lines.map((line) => ({ ...cloneDraft(line), id: line.id, position: line.position })) };
}
