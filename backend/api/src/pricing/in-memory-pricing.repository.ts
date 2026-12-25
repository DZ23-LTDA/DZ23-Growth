import { randomUUID } from 'node:crypto';

import { versionAt } from '../database/row-version.js';
import { commissionRulesVisibleTo } from './resolve-commission-rule.js';
import {
  applyPatch,
  validateCommissionRule,
  validatePriceListHeader,
  validatePriceListItems,
  validateSalesperson,
} from './pricing-validation.js';
import { sortPriceListItems } from './pricing.repository.js';
import { PricingError } from './pricing.types.js';

import type {
  Change,
  CommissionRuleQuery,
  PriceListQuery,
  PricingRepository,
  PricingScope,
  SalespersonQuery,
} from './pricing.repository.js';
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
  Salesperson,
  SalespersonInput,
  SalespersonPatch,
} from './pricing.types.js';

/** Transação em memória: só vale enquanto `InMemoryPricingRepository.transaction` roda. */
export type InMemoryPricingTransaction = { readonly id: number };

type Stored<T> = {
  tenantId: string;
  companyId: string;
  value: T;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  deletedAt?: string;
};

const priceListOf = (stored: Stored<PriceListRule>): PriceList => ({ ...structuredClone(stored.value), version: versionAt(stored.updatedAt), updatedBy: stored.updatedBy });

type State = {
  priceLists: Map<string, Stored<PriceListRule>>;
  salespeople: Map<string, Stored<Salesperson>>;
  commissionRules: Map<string, Stored<CommissionRule>>;
};

/**
 * F2-C1: repositório de preços em memória (app de teste e desenvolvimento sem banco), com o mesmo
 * contrato e as mesmas recusas do Postgres (únicos, alvo da regra, vendedor da empresa). As
 * transações rodam em série (como as travas de linha) e a que falha desfaz o que gravou.
 */
export class InMemoryPricingRepository implements PricingRepository<InMemoryPricingTransaction> {
  private state: State = { priceLists: new Map(), salespeople: new Map(), commissionRules: new Map() };
  private queue: Promise<unknown> = Promise.resolve();
  private openTransaction: InMemoryPricingTransaction | null = null;
  private transactionCount = 0;
  private clock = 0;

  /**
   * F2-C3: o item aparece em alguma tabela de preço da empresa — inclusive de tabela excluída (no
   * Postgres a linha de `price_list_items` continua lá). O catálogo em memória usa para recusar a
   * exclusão do item como o Postgres recusa.
   */
  referencesItem(scope: PricingScope, itemId: string): boolean {
    return [...this.state.priceLists.values()].some((stored) => stored.tenantId === scope.tenantId
      && stored.companyId === scope.companyId
      && stored.value.items.some((item) => item.itemId === itemId));
  }

  transaction<T>(work: (tx: InMemoryPricingTransaction) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const tx: InMemoryPricingTransaction = Object.freeze({ id: this.transactionCount });
      const snapshot = structuredClone(this.state);
      this.openTransaction = tx;
      try {
        return await work(tx);
      } catch (error) {
        this.state = snapshot;
        throw error;
      } finally {
        this.openTransaction = null;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async listPriceLists(scope: PricingScope, query: PriceListQuery = {}): Promise<PriceListSummary[]> {
    return this.visible(this.state.priceLists, scope)
      .filter((stored) => query.active === undefined || stored.value.active === query.active)
      .sort((left, right) => left.value.name.toLowerCase().localeCompare(right.value.name.toLowerCase()) || left.value.id.localeCompare(right.value.id))
      .map((stored) => {
        const { items, ...header } = priceListOf(stored);
        return { ...header, itemCount: items.length, createdAt: stored.createdAt, updatedAt: stored.updatedAt };
      });
  }

  async getPriceList(scope: PricingScope, id: string): Promise<PriceList | null> {
    const stored = this.find(this.state.priceLists, scope, id);
    return stored ? priceListOf(stored) : null;
  }

  async lockPriceList(tx: InMemoryPricingTransaction, scope: PricingScope, id: string): Promise<PriceList> {
    this.assertOpen(tx);
    return priceListOf(this.require(this.state.priceLists, scope, id, 'PRICE_LIST_NOT_FOUND'));
  }

  async createPriceList(tx: InMemoryPricingTransaction, scope: PricingScope, input: PriceListInput, actorId: string): Promise<PriceList> {
    this.assertOpen(tx);
    const { items = [], ...header } = input;
    const list: PriceListRule = { ...header, id: header.id ?? randomUUID(), name: header.name.trim(), items: [] };
    validatePriceListHeader(list);
    validatePriceListItems(items);
    this.assertNewId(list.id);
    this.assertUniqueName(scope, list.name, list.id);
    list.items = sortPriceListItems(items.map((item) => ({ ...item })));
    const stored = this.stamp(scope, list, actorId);
    this.state.priceLists.set(list.id, stored);
    return priceListOf(stored);
  }

  async updatePriceList(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, patch: PriceListPatch, actorId: string): Promise<Change<PriceList>> {
    this.assertOpen(tx);
    const stored = this.require(this.state.priceLists, scope, id, 'PRICE_LIST_NOT_FOUND');
    const before = priceListOf(stored);
    const next = applyPatch(structuredClone(stored.value), patch);
    next.name = next.name.trim();
    validatePriceListHeader(next);
    this.assertUniqueName(scope, next.name, id);
    this.touch(stored, next, actorId);
    return { before, after: priceListOf(stored) };
  }

  async replacePriceListItems(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, items: readonly PriceListItem[], actorId: string): Promise<PriceList> {
    this.assertOpen(tx);
    validatePriceListItems(items);
    const stored = this.require(this.state.priceLists, scope, id, 'PRICE_LIST_NOT_FOUND');
    this.touch(stored, { ...stored.value, items: sortPriceListItems(items.map((item) => ({ ...item }))) }, actorId);
    return priceListOf(stored);
  }

  async softDeletePriceList(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, actorId: string): Promise<void> {
    this.assertOpen(tx);
    const stored = this.require(this.state.priceLists, scope, id, 'PRICE_LIST_NOT_FOUND');
    this.touch(stored, stored.value, actorId);
    stored.deletedAt = stored.updatedAt;
  }

  async listSalespeople(scope: PricingScope, query: SalespersonQuery = {}): Promise<Salesperson[]> {
    return this.visible(this.state.salespeople, scope)
      .filter((stored) => query.active === undefined || stored.value.active === query.active)
      .sort((left, right) => left.value.name.toLowerCase().localeCompare(right.value.name.toLowerCase()) || left.value.id.localeCompare(right.value.id))
      .map((stored) => structuredClone(stored.value));
  }

  async getSalesperson(scope: PricingScope, id: string): Promise<Salesperson | null> {
    const stored = this.find(this.state.salespeople, scope, id);
    return stored ? structuredClone(stored.value) : null;
  }

  async findSalespersonByUserId(scope: PricingScope, userId: string): Promise<Salesperson | null> {
    const stored = this.visible(this.state.salespeople, scope).find((candidate) => candidate.value.userId === userId);
    return stored ? structuredClone(stored.value) : null;
  }

  async createSalesperson(tx: InMemoryPricingTransaction, scope: PricingScope, input: SalespersonInput, actorId: string): Promise<Salesperson> {
    this.assertOpen(tx);
    const person: Salesperson = { ...input, id: input.id ?? randomUUID(), name: input.name.trim() };
    validateSalesperson(person);
    this.assertNewId(person.id);
    this.assertUniqueUser(scope, person.userId, person.id);
    this.state.salespeople.set(person.id, this.stamp(scope, person, actorId));
    return structuredClone(person);
  }

  async updateSalesperson(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, patch: SalespersonPatch, actorId: string): Promise<Change<Salesperson>> {
    this.assertOpen(tx);
    const stored = this.require(this.state.salespeople, scope, id, 'SALESPERSON_NOT_FOUND');
    const before = structuredClone(stored.value);
    const next = applyPatch(structuredClone(stored.value), patch);
    next.name = next.name.trim();
    validateSalesperson(next);
    this.assertUniqueUser(scope, next.userId, id);
    this.touch(stored, next, actorId);
    return { before, after: structuredClone(next) };
  }

  async softDeleteSalesperson(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, actorId: string): Promise<void> {
    this.assertOpen(tx);
    const stored = this.require(this.state.salespeople, scope, id, 'SALESPERSON_NOT_FOUND');
    this.touch(stored, stored.value, actorId);
    stored.deletedAt = stored.updatedAt;
  }

  async listCommissionRules(scope: PricingScope, query: CommissionRuleQuery = {}): Promise<CommissionRule[]> {
    const rules = this.visible(this.state.commissionRules, scope)
      .filter((stored) => query.active === undefined || stored.value.active === query.active)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.value.id.localeCompare(right.value.id))
      .map((stored) => structuredClone(stored.value));
    return query.visibleToSalespersonIds === undefined ? rules : commissionRulesVisibleTo(rules, query.visibleToSalespersonIds);
  }

  async getCommissionRule(scope: PricingScope, id: string): Promise<CommissionRule | null> {
    const stored = this.find(this.state.commissionRules, scope, id);
    return stored ? structuredClone(stored.value) : null;
  }

  async createCommissionRule(tx: InMemoryPricingTransaction, scope: PricingScope, input: CommissionRuleInput, actorId: string): Promise<CommissionRule> {
    this.assertOpen(tx);
    const rule: CommissionRule = { ...input, id: input.id ?? randomUUID() };
    validateCommissionRule(rule);
    this.assertNewId(rule.id);
    this.assertRuleSalesperson(scope, rule.salespersonId);
    this.state.commissionRules.set(rule.id, this.stamp(scope, rule, actorId));
    return structuredClone(rule);
  }

  async updateCommissionRule(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, patch: CommissionRulePatch, actorId: string): Promise<Change<CommissionRule>> {
    this.assertOpen(tx);
    const stored = this.require(this.state.commissionRules, scope, id, 'COMMISSION_RULE_NOT_FOUND');
    const before = structuredClone(stored.value);
    const next = applyPatch(structuredClone(stored.value), patch, ['salespersonId']);
    validateCommissionRule(next);
    if (next.salespersonId !== before.salespersonId) this.assertRuleSalesperson(scope, next.salespersonId);
    this.touch(stored, next, actorId);
    return { before, after: structuredClone(next) };
  }

  async softDeleteCommissionRule(tx: InMemoryPricingTransaction, scope: PricingScope, id: string, actorId: string): Promise<void> {
    this.assertOpen(tx);
    const stored = this.require(this.state.commissionRules, scope, id, 'COMMISSION_RULE_NOT_FOUND');
    this.touch(stored, stored.value, actorId);
    stored.deletedAt = stored.updatedAt;
  }

  private visible<T>(map: Map<string, Stored<T>>, scope: PricingScope): Array<Stored<T>> {
    return [...map.values()].filter((stored) => (
      stored.tenantId === scope.tenantId && stored.companyId === scope.companyId && stored.deletedAt === undefined
    ));
  }

  private find<T>(map: Map<string, Stored<T>>, scope: PricingScope, id: string): Stored<T> | undefined {
    const stored = map.get(id);
    return stored && stored.tenantId === scope.tenantId && stored.companyId === scope.companyId && stored.deletedAt === undefined
      ? stored
      : undefined;
  }

  private require<T>(map: Map<string, Stored<T>>, scope: PricingScope, id: string, code: 'PRICE_LIST_NOT_FOUND' | 'SALESPERSON_NOT_FOUND' | 'COMMISSION_RULE_NOT_FOUND'): Stored<T> {
    const stored = this.find(map, scope, id);
    if (!stored) throw new PricingError(code);
    return stored;
  }

  private assertNewId(id: string): void {
    if (this.state.priceLists.has(id) || this.state.salespeople.has(id) || this.state.commissionRules.has(id)) {
      throw new PricingError('PRICING_ID_DUPLICATE');
    }
  }

  private assertUniqueName(scope: PricingScope, name: string, id: string): void {
    const key = name.trim().toLowerCase();
    if (this.visible(this.state.priceLists, scope).some((stored) => stored.value.id !== id && stored.value.name.trim().toLowerCase() === key)) {
      throw new PricingError('PRICE_LIST_NAME_DUPLICATE');
    }
  }

  private assertUniqueUser(scope: PricingScope, userId: string | undefined, id: string): void {
    if (userId === undefined) return;
    if (this.visible(this.state.salespeople, scope).some((stored) => stored.value.id !== id && stored.value.userId === userId)) {
      throw new PricingError('SALESPERSON_USER_DUPLICATE');
    }
  }

  private assertRuleSalesperson(scope: PricingScope, salespersonId: string | null): void {
    if (salespersonId !== null && !this.find(this.state.salespeople, scope, salespersonId)) {
      throw new PricingError('COMMISSION_RULE_SALESPERSON_NOT_FOUND');
    }
  }

  private now(): string {
    // Relógio monotônico: dois registros na mesma milissegundo mantêm a ordem de criação.
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }

  private stamp<T>(scope: PricingScope, value: T, actorId: string): Stored<T> {
    const at = this.now();
    return { tenantId: scope.tenantId, companyId: scope.companyId, value, createdAt: at, updatedAt: at, createdBy: actorId, updatedBy: actorId };
  }

  private touch<T>(stored: Stored<T>, value: T, actorId: string): void {
    stored.value = value;
    stored.updatedAt = this.now();
    stored.updatedBy = actorId;
  }

  private assertOpen(tx: InMemoryPricingTransaction): void {
    if (this.openTransaction !== tx) throw new Error('PRICING_TRANSACTION_CLOSED');
  }
}
