import { randomUUID } from 'node:crypto';

import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';

import { toCents } from '../../../shared/src/money.js';
import { versionOf } from '../database/row-version.js';

import {
  applyPatch,
  isUuid,
  validateCommissionRule,
  validatePriceListHeader,
  validatePriceListItems,
  validateSalesperson,
} from './pricing-validation.js';
import { commissionRules, priceListItems, priceLists, salespeople } from './pricing.schema.js';
import { PricingError } from './pricing.types.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CommissionRuleRow, PriceListItemRow, PriceListRow, SalespersonRow } from './pricing.schema.js';
import type {
  CommissionRule,
  CommissionRuleInput,
  CommissionRulePatch,
  PriceList,
  PriceListRule,
  PriceListInput,
  PriceListItem,
  PriceListPatch,
  PriceListSummary,
  PricingErrorCode,
  Salesperson,
  SalespersonInput,
  SalespersonPatch,
} from './pricing.types.js';

export type PricingScope = { tenantId: string; companyId: string };
export type PriceListQuery = { active?: boolean };
export type SalespersonQuery = { active?: boolean };
export type CommissionRuleQuery = {
  active?: boolean;
  /** "Só os seus" (`commissions` ownOnly): regras destes vendedores e as de todos. */
  visibleToSalespersonIds?: readonly string[];
};
export type Change<T> = { before: T; after: T };

/**
 * Contrato de armazenamento do domínio `pricing` (F2-C1). Escritas rodam na transação de quem
 * chama (`Tx`, já no escopo da empresa); leituras abrem a própria transação de escopo ou usam a
 * `tx` informada. Apagado (`deleted_at`) some de todas as leituras. Recusas são `PricingError`.
 */
export interface PricingRepository<Tx = DatabaseTransaction> {
  listPriceLists(scope: PricingScope, query?: PriceListQuery, tx?: Tx): Promise<PriceListSummary[]>;
  getPriceList(scope: PricingScope, id: string, tx?: Tx): Promise<PriceList | null>;
  createPriceList(tx: Tx, scope: PricingScope, input: PriceListInput, actorId: string): Promise<PriceList>;
  /** FIX-REV-E: trava a tabela viva (FOR UPDATE) e a devolve com os itens de agora; inexistente → PRICE_LIST_NOT_FOUND. */
  lockPriceList(tx: Tx, scope: PricingScope, id: string): Promise<PriceList>;
  updatePriceList(tx: Tx, scope: PricingScope, id: string, patch: PriceListPatch, actorId: string): Promise<Change<PriceList>>;
  /** Troca todos os itens da lista (lote de até 5 000 linhas). */
  replacePriceListItems(tx: Tx, scope: PricingScope, id: string, items: readonly PriceListItem[], actorId: string): Promise<PriceList>;
  softDeletePriceList(tx: Tx, scope: PricingScope, id: string, actorId: string): Promise<void>;

  listSalespeople(scope: PricingScope, query?: SalespersonQuery, tx?: Tx): Promise<Salesperson[]>;
  getSalesperson(scope: PricingScope, id: string, tx?: Tx): Promise<Salesperson | null>;
  findSalespersonByUserId(scope: PricingScope, userId: string, tx?: Tx): Promise<Salesperson | null>;
  createSalesperson(tx: Tx, scope: PricingScope, input: SalespersonInput, actorId: string): Promise<Salesperson>;
  updateSalesperson(tx: Tx, scope: PricingScope, id: string, patch: SalespersonPatch, actorId: string): Promise<Change<Salesperson>>;
  softDeleteSalesperson(tx: Tx, scope: PricingScope, id: string, actorId: string): Promise<void>;

  listCommissionRules(scope: PricingScope, query?: CommissionRuleQuery, tx?: Tx): Promise<CommissionRule[]>;
  getCommissionRule(scope: PricingScope, id: string, tx?: Tx): Promise<CommissionRule | null>;
  createCommissionRule(tx: Tx, scope: PricingScope, input: CommissionRuleInput, actorId: string): Promise<CommissionRule>;
  updateCommissionRule(tx: Tx, scope: PricingScope, id: string, patch: CommissionRulePatch, actorId: string): Promise<Change<CommissionRule>>;
  softDeleteCommissionRule(tx: Tx, scope: PricingScope, id: string, actorId: string): Promise<void>;
}

/** Centavos → texto decimal do `numeric(14,2)` ("1999" → "19.99"), sem float. */
export function centsToDecimal(cents: number): string {
  const negative = cents < 0;
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Itens em ordem estável (item, depois variação; sem variação primeiro). */
export function sortPriceListItems(items: readonly PriceListItem[]): PriceListItem[] {
  return [...items].sort((left, right) => (
    left.itemId === right.itemId
      ? (left.variantId ?? '').localeCompare(right.variantId ?? '')
      : left.itemId.localeCompare(right.itemId)
  ));
}

const UNIQUE_ERRORS: Record<string, PricingErrorCode> = {
  uq_price_lists_name: 'PRICE_LIST_NAME_DUPLICATE',
  uq_salespeople_user: 'SALESPERSON_USER_DUPLICATE',
  price_list_items_target_key: 'PRICE_LIST_ITEM_DUPLICATE',
  price_lists_pkey: 'PRICING_ID_DUPLICATE',
  salespeople_pkey: 'PRICING_ID_DUPLICATE',
  commission_rules_pkey: 'PRICING_ID_DUPLICATE',
};

/** FK compostas (000600 e, da F2-C3, 000950): referência inexistente ou de outra empresa. */
const FOREIGN_KEY_ERRORS: Record<string, PricingErrorCode> = {
  price_list_items_price_list_fkey: 'PRICE_LIST_NOT_FOUND',
  price_list_items_item_fkey: 'PRICING_ITEM_NOT_FOUND',
  price_list_items_variant_fkey: 'PRICING_VARIANT_NOT_FOUND',
  commission_rules_item_fkey: 'PRICING_ITEM_NOT_FOUND',
  commission_rules_category_fkey: 'PRICING_CATEGORY_NOT_FOUND',
};

/**
 * Postgres. Os filtros por tenant/empresa repetem o RLS de propósito (defesa em profundidade): o
 * RLS da transação é quem garante; o filtro deixa a consulta usar o índice.
 */
export class DrizzlePricingRepository implements PricingRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  private read<T>(scope: PricingScope, tx: DatabaseTransaction | undefined, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.database.withTenantScope(scope, work);
  }

  async listPriceLists(scope: PricingScope, query: PriceListQuery = {}, tx?: DatabaseTransaction): Promise<PriceListSummary[]> {
    return this.read(scope, tx, async (t) => {
      const rows = await t.select({
        list: priceLists,
        version: versionOf(priceLists.updatedAt),
        // Correlação escrita por extenso: dentro do sql`` o Drizzle não qualifica a coluna com a tabela.
        itemCount: sql<number>`(SELECT pg_catalog.count(*)::int FROM public.price_list_items AS item WHERE item.tenant_id = "price_lists"."tenant_id" AND item.company_id = "price_lists"."company_id" AND item.price_list_id = "price_lists"."id")`,
      }).from(priceLists)
        .where(and(
          eq(priceLists.tenantId, scope.tenantId),
          eq(priceLists.companyId, scope.companyId),
          isNull(priceLists.deletedAt),
          query.active === undefined ? undefined : eq(priceLists.active, query.active),
        ))
        .orderBy(sql`pg_catalog.lower(${priceLists.name})`, asc(priceLists.id));
      return rows.map(({ list, itemCount, version }) => ({
        ...priceListHeaderFromRow(list, version),
        itemCount: Number(itemCount),
        createdAt: list.createdAt.toISOString(),
        updatedAt: list.updatedAt.toISOString(),
      }));
    });
  }

  async getPriceList(scope: PricingScope, id: string, tx?: DatabaseTransaction): Promise<PriceList | null> {
    if (!isUuid(id)) return null;
    return this.read(scope, tx, (t) => this.loadPriceList(t, scope, id));
  }

  async createPriceList(tx: DatabaseTransaction, scope: PricingScope, input: PriceListInput, actorId: string): Promise<PriceList> {
    const { items = [], ...header } = input;
    const list = { ...header, id: header.id ?? randomUUID() };
    validatePriceListHeader(list);
    validatePriceListItems(items);
    await guard(tx.insert(priceLists).values({
      ...scopeValues(scope),
      id: list.id,
      ...priceListColumns(list),
      createdBy: actorId,
      updatedBy: actorId,
    }));
    await this.insertItems(tx, scope, list.id, items, actorId);
    return (await this.loadPriceList(tx, scope, list.id))!;
  }

  async updatePriceList(tx: DatabaseTransaction, scope: PricingScope, id: string, patch: PriceListPatch, actorId: string): Promise<Change<PriceList>> {
    const before = await this.lockPriceList(tx, scope, id);
    const { items: _items, ...header } = before;
    const next = applyPatch(header, patch);
    validatePriceListHeader(next);
    await guard(tx.update(priceLists)
      .set({ ...priceListColumns(next), updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(priceLists.tenantId, scope.tenantId), eq(priceLists.companyId, scope.companyId), eq(priceLists.id, id))));
    return { before, after: (await this.loadPriceList(tx, scope, id))! };
  }

  async replacePriceListItems(tx: DatabaseTransaction, scope: PricingScope, id: string, items: readonly PriceListItem[], actorId: string): Promise<PriceList> {
    validatePriceListItems(items);
    await this.lockPriceList(tx, scope, id);
    await tx.delete(priceListItems).where(and(
      eq(priceListItems.tenantId, scope.tenantId),
      eq(priceListItems.companyId, scope.companyId),
      eq(priceListItems.priceListId, id),
    ));
    await this.insertItems(tx, scope, id, items, actorId);
    await tx.update(priceLists)
      .set({ updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(priceLists.tenantId, scope.tenantId), eq(priceLists.companyId, scope.companyId), eq(priceLists.id, id)));
    return (await this.loadPriceList(tx, scope, id))!;
  }

  async softDeletePriceList(tx: DatabaseTransaction, scope: PricingScope, id: string, actorId: string): Promise<void> {
    await this.lockPriceList(tx, scope, id);
    await tx.update(priceLists)
      .set({ deletedAt: sql`pg_catalog.now()`, updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(priceLists.tenantId, scope.tenantId), eq(priceLists.companyId, scope.companyId), eq(priceLists.id, id)));
  }

  async listSalespeople(scope: PricingScope, query: SalespersonQuery = {}, tx?: DatabaseTransaction): Promise<Salesperson[]> {
    return this.read(scope, tx, async (t) => {
      const rows = await t.select().from(salespeople)
        .where(and(
          eq(salespeople.tenantId, scope.tenantId),
          eq(salespeople.companyId, scope.companyId),
          isNull(salespeople.deletedAt),
          query.active === undefined ? undefined : eq(salespeople.active, query.active),
        ))
        .orderBy(sql`pg_catalog.lower(${salespeople.name})`, asc(salespeople.id));
      return rows.map(salespersonFromRow);
    });
  }

  async getSalesperson(scope: PricingScope, id: string, tx?: DatabaseTransaction): Promise<Salesperson | null> {
    if (!isUuid(id)) return null;
    return this.read(scope, tx, (t) => this.loadSalesperson(t, scope, id, false));
  }

  /** O nome de cada vendedor pedido que existe, numa leitura só (também o inativo). */
  async salespersonNames(scope: PricingScope, ids: readonly string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter(isUuid).map((id) => id.toLowerCase()))];
    if (wanted.length === 0) return new Map();
    return this.read(scope, undefined, async (t) => new Map((await t.select({ id: salespeople.id, name: salespeople.name }).from(salespeople)
      .where(and(eq(salespeople.tenantId, scope.tenantId), eq(salespeople.companyId, scope.companyId), inArray(salespeople.id, wanted), isNull(salespeople.deletedAt))))
      .map((row) => [row.id, row.name])));
  }

  async findSalespersonByUserId(scope: PricingScope, userId: string, tx?: DatabaseTransaction): Promise<Salesperson | null> {
    return this.read(scope, tx, async (t) => {
      const [row] = await t.select().from(salespeople)
        .where(and(
          eq(salespeople.tenantId, scope.tenantId),
          eq(salespeople.companyId, scope.companyId),
          eq(salespeople.userId, userId),
          isNull(salespeople.deletedAt),
        ))
        .limit(1);
      return row ? salespersonFromRow(row) : null;
    });
  }

  async createSalesperson(tx: DatabaseTransaction, scope: PricingScope, input: SalespersonInput, actorId: string): Promise<Salesperson> {
    const person: Salesperson = { ...input, id: input.id ?? randomUUID() };
    validateSalesperson(person);
    const [row] = await guard(tx.insert(salespeople).values({
      ...scopeValues(scope),
      id: person.id,
      ...salespersonColumns(person),
      createdBy: actorId,
      updatedBy: actorId,
    }).returning());
    return salespersonFromRow(row!);
  }

  async updateSalesperson(tx: DatabaseTransaction, scope: PricingScope, id: string, patch: SalespersonPatch, actorId: string): Promise<Change<Salesperson>> {
    const before = await this.requireSalesperson(tx, scope, id);
    const next = applyPatch(before, patch);
    validateSalesperson(next);
    const [row] = await guard(tx.update(salespeople)
      .set({ ...salespersonColumns(next), updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(salespeople.tenantId, scope.tenantId), eq(salespeople.companyId, scope.companyId), eq(salespeople.id, id)))
      .returning());
    return { before, after: salespersonFromRow(row!) };
  }

  async softDeleteSalesperson(tx: DatabaseTransaction, scope: PricingScope, id: string, actorId: string): Promise<void> {
    await this.requireSalesperson(tx, scope, id);
    await tx.update(salespeople)
      .set({ deletedAt: sql`pg_catalog.now()`, updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(salespeople.tenantId, scope.tenantId), eq(salespeople.companyId, scope.companyId), eq(salespeople.id, id)));
  }

  async listCommissionRules(scope: PricingScope, query: CommissionRuleQuery = {}, tx?: DatabaseTransaction): Promise<CommissionRule[]> {
    const own = query.visibleToSalespersonIds?.filter(isUuid);
    return this.read(scope, tx, async (t) => {
      const rows = await t.select().from(commissionRules)
        .where(and(
          eq(commissionRules.tenantId, scope.tenantId),
          eq(commissionRules.companyId, scope.companyId),
          isNull(commissionRules.deletedAt),
          query.active === undefined ? undefined : eq(commissionRules.active, query.active),
          own === undefined
            ? undefined
            : own.length === 0
              ? isNull(commissionRules.salespersonId)
              : or(isNull(commissionRules.salespersonId), inArray(commissionRules.salespersonId, own)),
        ))
        .orderBy(asc(commissionRules.createdAt), asc(commissionRules.id));
      return rows.map(commissionRuleFromRow);
    });
  }

  async getCommissionRule(scope: PricingScope, id: string, tx?: DatabaseTransaction): Promise<CommissionRule | null> {
    if (!isUuid(id)) return null;
    return this.read(scope, tx, (t) => this.loadCommissionRule(t, scope, id, false));
  }

  async createCommissionRule(tx: DatabaseTransaction, scope: PricingScope, input: CommissionRuleInput, actorId: string): Promise<CommissionRule> {
    const rule: CommissionRule = { ...input, id: input.id ?? randomUUID() };
    validateCommissionRule(rule);
    await this.requireRuleSalesperson(tx, scope, rule.salespersonId);
    const [row] = await guard(tx.insert(commissionRules).values({
      ...scopeValues(scope),
      id: rule.id,
      ...commissionRuleColumns(rule),
      createdBy: actorId,
      updatedBy: actorId,
    }).returning());
    return commissionRuleFromRow(row!);
  }

  async updateCommissionRule(tx: DatabaseTransaction, scope: PricingScope, id: string, patch: CommissionRulePatch, actorId: string): Promise<Change<CommissionRule>> {
    const before = await this.requireCommissionRule(tx, scope, id);
    const next = applyPatch(before, patch, ['salespersonId']);
    validateCommissionRule(next);
    if (next.salespersonId !== before.salespersonId) await this.requireRuleSalesperson(tx, scope, next.salespersonId);
    const [row] = await guard(tx.update(commissionRules)
      .set({ ...commissionRuleColumns(next), updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(commissionRules.tenantId, scope.tenantId), eq(commissionRules.companyId, scope.companyId), eq(commissionRules.id, id)))
      .returning());
    return { before, after: commissionRuleFromRow(row!) };
  }

  async softDeleteCommissionRule(tx: DatabaseTransaction, scope: PricingScope, id: string, actorId: string): Promise<void> {
    await this.requireCommissionRule(tx, scope, id);
    await tx.update(commissionRules)
      .set({ deletedAt: sql`pg_catalog.now()`, updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(commissionRules.tenantId, scope.tenantId), eq(commissionRules.companyId, scope.companyId), eq(commissionRules.id, id)));
  }

  private async insertItems(tx: DatabaseTransaction, scope: PricingScope, priceListId: string, items: readonly PriceListItem[], actorId: string): Promise<void> {
    // Lotes de 1 000 linhas: abaixo do limite de parâmetros do protocolo do Postgres (65 535).
    for (let start = 0; start < items.length; start += 1000) {
      await guard(tx.insert(priceListItems).values(items.slice(start, start + 1000).map((item) => ({
        ...scopeValues(scope),
        priceListId,
        itemId: item.itemId,
        variantId: item.variantId ?? null,
        price: centsToDecimal(item.priceCents),
        createdBy: actorId,
        updatedBy: actorId,
      }))));
    }
  }

  private async loadPriceList(tx: DatabaseTransaction, scope: PricingScope, id: string, lock = false): Promise<PriceList | null> {
    const query = tx.select({ list: priceLists, version: versionOf(priceLists.updatedAt) }).from(priceLists)
      .where(and(eq(priceLists.tenantId, scope.tenantId), eq(priceLists.companyId, scope.companyId), eq(priceLists.id, id), isNull(priceLists.deletedAt)));
    const [row] = lock ? await query.for('update') : await query;
    if (!row) return null;
    const items = await tx.select().from(priceListItems)
      .where(and(eq(priceListItems.tenantId, scope.tenantId), eq(priceListItems.companyId, scope.companyId), eq(priceListItems.priceListId, id)));
    return { ...priceListHeaderFromRow(row.list, row.version), items: sortPriceListItems(items.map(priceListItemFromRow)) };
  }

  async lockPriceList(tx: DatabaseTransaction, scope: PricingScope, id: string): Promise<PriceList> {
    const list = isUuid(id) ? await this.loadPriceList(tx, scope, id, true) : null;
    if (!list) throw new PricingError('PRICE_LIST_NOT_FOUND');
    return list;
  }

  private async loadSalesperson(tx: DatabaseTransaction, scope: PricingScope, id: string, lock: boolean): Promise<Salesperson | null> {
    const query = tx.select().from(salespeople)
      .where(and(eq(salespeople.tenantId, scope.tenantId), eq(salespeople.companyId, scope.companyId), eq(salespeople.id, id), isNull(salespeople.deletedAt)));
    const [row] = lock ? await query.for('update') : await query;
    return row ? salespersonFromRow(row) : null;
  }

  private async requireSalesperson(tx: DatabaseTransaction, scope: PricingScope, id: string): Promise<Salesperson> {
    const person = isUuid(id) ? await this.loadSalesperson(tx, scope, id, true) : null;
    if (!person) throw new PricingError('SALESPERSON_NOT_FOUND');
    return person;
  }

  /** Vendedor da regra precisa existir (não apagado) nesta empresa; a FK composta é a última linha. */
  private async requireRuleSalesperson(tx: DatabaseTransaction, scope: PricingScope, salespersonId: string | null): Promise<void> {
    if (salespersonId === null) return;
    const person = isUuid(salespersonId) ? await this.loadSalesperson(tx, scope, salespersonId, true) : null;
    if (!person) throw new PricingError('COMMISSION_RULE_SALESPERSON_NOT_FOUND');
  }

  private async loadCommissionRule(tx: DatabaseTransaction, scope: PricingScope, id: string, lock: boolean): Promise<CommissionRule | null> {
    const query = tx.select().from(commissionRules)
      .where(and(eq(commissionRules.tenantId, scope.tenantId), eq(commissionRules.companyId, scope.companyId), eq(commissionRules.id, id), isNull(commissionRules.deletedAt)));
    const [row] = lock ? await query.for('update') : await query;
    return row ? commissionRuleFromRow(row) : null;
  }

  private async requireCommissionRule(tx: DatabaseTransaction, scope: PricingScope, id: string): Promise<CommissionRule> {
    const rule = isUuid(id) ? await this.loadCommissionRule(tx, scope, id, true) : null;
    if (!rule) throw new PricingError('COMMISSION_RULE_NOT_FOUND');
    return rule;
  }
}

type PgFailure = { code?: string; constraint?: string; cause?: PgFailure };

/** Traduz a recusa do banco (único, FK) para `PricingError`; o resto sobe como veio. */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    const failure = ((error as PgFailure).cause ?? error) as PgFailure;
    if (failure.code === '23505' && failure.constraint && UNIQUE_ERRORS[failure.constraint]) {
      throw new PricingError(UNIQUE_ERRORS[failure.constraint]!);
    }
    if (failure.code === '23503' && failure.constraint === 'commission_rules_salesperson_fkey') {
      throw new PricingError('COMMISSION_RULE_SALESPERSON_NOT_FOUND');
    }
    if (failure.code === '23503' && failure.constraint && FOREIGN_KEY_ERRORS[failure.constraint]) {
      throw new PricingError(FOREIGN_KEY_ERRORS[failure.constraint]!);
    }
    throw error;
  }
}

function scopeValues(scope: PricingScope) {
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

function priceListColumns(list: Omit<PriceListRule, 'items'>) {
  return {
    name: list.name.trim(),
    kind: list.kind,
    adjustmentBp: list.adjustmentBp ?? null,
    appliesTo: list.appliesTo,
    validFrom: list.validFrom ?? null,
    validTo: list.validTo ?? null,
    active: list.active,
  };
}

function salespersonColumns(person: Salesperson) {
  return {
    name: person.name.trim(),
    userId: person.userId ?? null,
    email: person.email ?? null,
    defaultCommissionBp: person.defaultCommissionBp ?? null,
    active: person.active,
    legacySource: person.legacySource ?? null,
  };
}

function commissionRuleColumns(rule: CommissionRule) {
  return {
    salespersonId: rule.salespersonId,
    scope: rule.scope,
    categoryId: rule.categoryId ?? null,
    itemId: rule.itemId ?? null,
    percentBp: rule.percentBp,
    base: rule.base,
    validFrom: rule.validFrom ?? null,
    validTo: rule.validTo ?? null,
    active: rule.active,
    legacySource: rule.legacySource ?? null,
  };
}

/** Tira as chaves vazias (`null`/`undefined`): campo opcional ausente nunca vira `undefined` explícito. */
function defined<T>(value: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined)) as T;
}

function priceListHeaderFromRow(row: PriceListRow, version: string): Omit<PriceList, 'items'> {
  return defined<Omit<PriceList, 'items'>>({
    id: row.id,
    name: row.name,
    kind: row.kind,
    adjustmentBp: row.adjustmentBp ?? undefined,
    appliesTo: row.appliesTo,
    validFrom: row.validFrom ?? undefined,
    validTo: row.validTo ?? undefined,
    active: row.active,
    version,
    updatedBy: row.updatedBy,
  });
}

function priceListItemFromRow(row: PriceListItemRow): PriceListItem {
  return defined<PriceListItem>({ itemId: row.itemId, variantId: row.variantId ?? undefined, priceCents: toCents(row.price) });
}

function salespersonFromRow(row: SalespersonRow): Salesperson {
  return defined<Salesperson>({
    id: row.id,
    name: row.name,
    userId: row.userId ?? undefined,
    email: row.email ?? undefined,
    defaultCommissionBp: row.defaultCommissionBp ?? undefined,
    active: row.active,
    legacySource: row.legacySource ?? undefined,
  });
}

function commissionRuleFromRow(row: CommissionRuleRow): CommissionRule {
  return {
    ...defined<Omit<CommissionRule, 'salespersonId'>>({
      id: row.id,
      scope: row.scope,
      categoryId: row.categoryId ?? undefined,
      itemId: row.itemId ?? undefined,
      percentBp: row.percentBp,
      base: row.base,
      validFrom: row.validFrom ?? undefined,
      validTo: row.validTo ?? undefined,
      active: row.active,
      legacySource: row.legacySource ?? undefined,
    }),
    salespersonId: row.salespersonId ?? null,
  };
}
