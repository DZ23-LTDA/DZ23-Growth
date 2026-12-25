import { randomUUID } from 'node:crypto';

import { businessToday } from '../../../../shared/src/finance.js';
import { InMemoryBusinessTimeZones } from '../../companies/business-time-zone.js';

import {
  DEFAULT_BANK_ACCOUNT,
  DEFAULT_CHART,
  FINANCE_DEFAULTS_ACTOR,
  defaultBankAccountId,
  defaultCategoryId,
} from './default-chart.js';
import { FINANCE_SYSTEM_CATEGORY_ACTOR, FINANCE_SYSTEM_CATEGORY_POSITION, financeSystemCategoryId, financeSystemCategoryOf } from './system-categories.js';
import {
  FinanceSetupError,
  accountInUseBySettings,
  checkCategoryTree,
  checkCostCenterUnique,
  draftBankAccount,
  draftCategory,
  draftCostCenter,
  draftSettings,
  emptySettings,
  nameKey,
  unknownRefs,
} from './setup.repository.js';

import type {
  BankAccountInput,
  CategoryInput,
  CostCenterInput,
  FinanceBankAccount,
  FinanceCategory,
  FinanceCostCenter,
  FinanceRefs,
  FinanceScope,
  FinanceSettings,
  FinanceSettingsPatch,
  FinanceSetupRepository,
  UnknownRef,
} from './setup.repository.js';
import type { CategoryKind } from './setup.schema.js';
import type { FinanceSystemCategoryKey } from './system-categories.js';

type Store = {
  categories: Map<string, FinanceCategory>;
  costCenters: Map<string, FinanceCostCenter>;
  bankAccounts: Map<string, FinanceBankAccount>;
  settings: FinanceSettings | null;
};

/**
 * F3-B1: cadastros financeiros em memória (app de teste e testes de unidade), com as MESMAS regras do
 * repositório do Postgres (`helpers/finance-setup-contract.ts` roda nos dois). A transação é ignorada.
 * Devolve sempre cópias.
 */
export class InMemoryFinanceSetupRepository implements FinanceSetupRepository<unknown> {
  private readonly companies = new Map<string, Store>();
  private readonly zones = new InMemoryBusinessTimeZones();

  constructor(private readonly options: { now?: () => Date; newId?: () => string } = {}) {}

  /** F3-FUSO (testes): o fuso de negócio da empresa; sem ele, America/Sao_Paulo. */
  setBusinessTimeZone(scope: FinanceScope, timeZone: string): void {
    this.zones.set(scope, timeZone);
  }

  async businessTimeZone(_tx: unknown, scope: FinanceScope): Promise<string> {
    return this.zones.get(scope);
  }

  private store(scope: FinanceScope): Store {
    const key = `${scope.tenantId}\u0000${scope.companyId}`;
    let store = this.companies.get(key);
    if (!store) {
      store = { categories: new Map(), costCenters: new Map(), bankAccounts: new Map(), settings: null };
      this.companies.set(key, store);
    }
    return store;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private newId = (): string => this.options.newId?.() ?? randomUUID();

  /** O mesmo que `dz23_private.f3_provision_finance_defaults`: idempotente, ids por HKDF. */
  async provisionDefaults(scope: FinanceScope): Promise<void> {
    const store = this.store(scope);
    const stamp = this.now().toISOString();
    for (const entry of DEFAULT_CHART) {
      const id = defaultCategoryId(scope, entry.key);
      const taken = [...store.categories.values()].some((category) => category.id === id
        || (category.parentId === null && nameKey(category.name) === nameKey(entry.name))
        || (entry.systemKey !== null && category.systemKey === entry.systemKey));
      if (taken) continue;
      store.categories.set(id, { id, parentId: null, name: entry.name, kind: entry.kind, dreGroup: entry.dreGroup, systemKey: entry.systemKey,
        active: true, position: entry.position, legacySource: null, createdAt: stamp, updatedAt: stamp, createdBy: FINANCE_DEFAULTS_ACTOR, updatedBy: null });
    }
    const accountId = defaultBankAccountId(scope);
    const hasDefault = [...store.bankAccounts.values()].some((account) => account.isDefault);
    if (!store.bankAccounts.has(accountId) && !hasDefault) {
      store.bankAccounts.set(accountId, { id: accountId, name: DEFAULT_BANK_ACCOUNT.name, kind: DEFAULT_BANK_ACCOUNT.kind, bankCode: null, branch: null,
        accountNumber: null, openingBalanceCents: 0, openingDate: businessToday(this.now(), this.zones.get(scope)), isDefault: true, active: true, legacySource: null,
        createdAt: stamp, updatedAt: stamp, createdBy: FINANCE_DEFAULTS_ACTOR, updatedBy: null });
    }
    if (!store.settings) store.settings = { ...emptySettings(), updatedAt: stamp, updatedBy: FINANCE_DEFAULTS_ACTOR };
  }

  async listCategories(_tx: unknown, scope: FinanceScope, filter: { kind?: CategoryKind; active?: boolean } = {}): Promise<FinanceCategory[]> {
    return [...this.store(scope).categories.values()]
      .filter((category) => (filter.kind === undefined || category.kind === filter.kind) && (filter.active === undefined || category.active === filter.active))
      .sort((left, right) => left.position - right.position || left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
      .map((category) => ({ ...category }));
  }

  async categoryBySystemKey(_tx: unknown, scope: FinanceScope, key: string): Promise<FinanceCategory> {
    const found = [...this.store(scope).categories.values()].find((category) => category.systemKey === key);
    if (!found) throw new FinanceSetupError('FINANCE_SYSTEM_CATEGORY_MISSING');
    return { ...found };
  }

  /** O mesmo que `dz23_private.f4_finance_system_category`: cria na primeira vez (nome já usado → "(sistema)"), depois devolve a mesma. */
  async ensureSystemCategory(tx: unknown, scope: FinanceScope, key: FinanceSystemCategoryKey): Promise<FinanceCategory> {
    const store = this.store(scope);
    if (![...store.categories.values()].some((category) => category.systemKey === key)) {
      const entry = financeSystemCategoryOf(key);
      const taken = [...store.categories.values()].some((category) => category.parentId === null && nameKey(category.name) === nameKey(entry.name));
      const id = financeSystemCategoryId(scope, key);
      const stamp = this.now().toISOString();
      store.categories.set(id, { id, parentId: null, name: taken ? `${entry.name} (sistema)` : entry.name, kind: entry.kind, dreGroup: entry.dreGroup, systemKey: key,
        active: true, position: FINANCE_SYSTEM_CATEGORY_POSITION, legacySource: null, createdAt: stamp, updatedAt: stamp, createdBy: FINANCE_SYSTEM_CATEGORY_ACTOR,
        updatedBy: null });
    }
    return this.categoryBySystemKey(tx, scope, key);
  }

  async saveCategory(_tx: unknown, scope: FinanceScope, input: CategoryInput, actorId: string): Promise<FinanceCategory> {
    const store = this.store(scope);
    const current = input.id === undefined ? null : store.categories.get(input.id.toLowerCase()) ?? null;
    if (input.id !== undefined && !current) throw new FinanceSetupError('FINANCE_CATEGORY_NOT_FOUND');
    const draft = draftCategory(input, current, this.newId);
    checkCategoryTree([...store.categories.values()], draft);
    const stamp = this.now().toISOString();
    const saved: FinanceCategory = current
      ? { ...current, ...draft, updatedAt: stamp, updatedBy: actorId }
      : { ...draft, legacySource: null, createdAt: stamp, updatedAt: stamp, createdBy: actorId, updatedBy: actorId };
    store.categories.set(saved.id, saved);
    return { ...saved };
  }

  async listCostCenters(_tx: unknown, scope: FinanceScope, filter: { active?: boolean } = {}): Promise<FinanceCostCenter[]> {
    return [...this.store(scope).costCenters.values()]
      .filter((center) => filter.active === undefined || center.active === filter.active)
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
      .map((center) => ({ ...center }));
  }

  async saveCostCenter(_tx: unknown, scope: FinanceScope, input: CostCenterInput, actorId: string): Promise<FinanceCostCenter> {
    const store = this.store(scope);
    const current = input.id === undefined ? null : store.costCenters.get(input.id.toLowerCase()) ?? null;
    if (input.id !== undefined && !current) throw new FinanceSetupError('FINANCE_COST_CENTER_NOT_FOUND');
    const draft = draftCostCenter(input, current, this.newId);
    checkCostCenterUnique([...store.costCenters.values()], draft);
    const stamp = this.now().toISOString();
    const saved: FinanceCostCenter = current
      ? { ...current, ...draft, updatedAt: stamp, updatedBy: actorId }
      : { ...draft, legacySource: null, createdAt: stamp, updatedAt: stamp, createdBy: actorId, updatedBy: actorId };
    store.costCenters.set(saved.id, saved);
    return { ...saved };
  }

  async listBankAccounts(_tx: unknown, scope: FinanceScope, filter: { active?: boolean } = {}): Promise<FinanceBankAccount[]> {
    return [...this.store(scope).bankAccounts.values()]
      .filter((account) => filter.active === undefined || account.active === filter.active)
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
      .map((account) => ({ ...account }));
  }

  /** F3-FIX7b (3): a trava é obrigatória no contrato; em memória não há concorrência (nada a travar). */
  async lockBankAccount(_tx: unknown, _scope: FinanceScope, _accountId: string, _mode: 'update' | 'share' = 'update'): Promise<void> {}

  async saveBankAccount(_tx: unknown, scope: FinanceScope, input: BankAccountInput, actorId: string): Promise<FinanceBankAccount> {
    const store = this.store(scope);
    const current = input.id === undefined ? null : store.bankAccounts.get(input.id.toLowerCase()) ?? null;
    if (input.id !== undefined && !current) throw new FinanceSetupError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    const draft = draftBankAccount(input, current, this.newId);
    if (current?.active && !draft.active) {
      const inUse = accountInUseBySettings(store.settings ?? emptySettings(), draft.id);
      if (inUse) throw inUse;
    }
    const stamp = this.now().toISOString();
    if (draft.isDefault && !current?.isDefault) {
      for (const account of store.bankAccounts.values()) {
        if (account.isDefault && account.id !== draft.id) store.bankAccounts.set(account.id, { ...account, isDefault: false, updatedAt: stamp, updatedBy: actorId });
      }
    }
    const saved: FinanceBankAccount = current
      ? { ...current, ...draft, updatedAt: stamp, updatedBy: actorId }
      : { ...draft, legacySource: null, createdAt: stamp, updatedAt: stamp, createdBy: actorId, updatedBy: actorId };
    store.bankAccounts.set(saved.id, saved);
    return { ...saved };
  }

  async getSettings(_tx: unknown, scope: FinanceScope): Promise<FinanceSettings> {
    return { ...(this.store(scope).settings ?? emptySettings()) };
  }

  async saveSettings(_tx: unknown, scope: FinanceScope, patch: FinanceSettingsPatch, actorId: string): Promise<FinanceSettings> {
    const store = this.store(scope);
    const active = new Set([...store.bankAccounts.values()].filter((account) => account.active).map((account) => account.id));
    const next = draftSettings(store.settings ?? emptySettings(), patch, active);
    store.settings = { ...next, updatedAt: this.now().toISOString(), updatedBy: actorId };
    return { ...store.settings };
  }

  async unknownIds(_tx: unknown, scope: FinanceScope, refs: FinanceRefs): Promise<UnknownRef[]> {
    const store = this.store(scope);
    return unknownRefs(refs, {
      categoryIds: new Set(store.categories.keys()),
      costCenterIds: new Set(store.costCenters.keys()),
      bankAccountIds: new Set(store.bankAccounts.keys()),
    });
  }
}
