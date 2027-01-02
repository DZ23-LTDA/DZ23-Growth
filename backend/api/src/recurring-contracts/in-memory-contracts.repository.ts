import { versionAt } from '../database/row-version.js';
import { applyPatch, assertContractTransition, isUuid, normalizeAccumulated, validateAdjustment, validateBilling, validateContract } from './contracts-validation.js';
import {
  adjustmentFromInput,
  billingFromInput,
  contractHeaderFromInput,
  normalizeSearch,
  patchContractHeader,
  prepareContractItems,
} from './contracts.repository.js';
import { ContractError } from './contracts.types.js';

import type { Change, ContractHeader, ContractQuery, ContractsRepository, ContractsScope } from './contracts.repository.js';
import type {
  ContractAdjustmentInput,
  ContractAdjustmentPatch,
  ContractAdjustmentRecord,
  ContractBilling,
  ContractBillingInput,
  ContractBillingPatch,
  ContractInput,
  ContractPatch,
  RecurringContract,
  RecurringContractSummary,
} from './contracts.types.js';

/** Transação em memória: só vale enquanto `InMemoryContractsRepository.transaction` roda. */
export type InMemoryContractsTransaction = { readonly id: number };


type Scoped<T> = { tenantId: string; companyId: string; value: T; deletedAt?: string };

type State = {
  contracts: Map<string, Scoped<RecurringContract>>;
  billings: Map<string, Scoped<ContractBilling>>;
  adjustments: Map<string, Scoped<ContractAdjustmentRecord>>;
};

/**
 * F2-D1: contratos recorrentes em memória (app de teste e desenvolvimento sem banco), com o mesmo
 * contrato e as mesmas recusas de forma do Postgres (número e id únicos, uma cobrança e um
 * reajuste por competência). Não confere pessoa, vendedor e item do catálogo (no banco, FKs
 * compostas): quem grava (D3/E3) já confere pelos repositórios de pessoas e catálogo. A busca olha
 * número e observações (o banco também olha o nome da pessoa). As transações rodam em série (como
 * as travas de linha) e a que falha desfaz o que gravou.
 */
export class InMemoryContractsRepository implements ContractsRepository<InMemoryContractsTransaction> {
  private state: State = { contracts: new Map(), billings: new Map(), adjustments: new Map() };
  private queue: Promise<unknown> = Promise.resolve();
  private openTransaction: InMemoryContractsTransaction | null = null;
  private transactionCount = 0;
  private clock = 0;

  transaction<T>(work: (tx: InMemoryContractsTransaction) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const tx: InMemoryContractsTransaction = Object.freeze({ id: this.transactionCount });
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

  async list(scope: ContractsScope, query: ContractQuery = {}): Promise<RecurringContractSummary[]> {
    const q = query.q?.trim() ? normalizeSearch(query.q) : undefined;
    return this.aliveContracts(scope)
      .filter((contract) => query.status === undefined || contract.status === query.status)
      .filter((contract) => query.partyId === undefined || contract.partyId === query.partyId)
      .filter((contract) => query.ownerIds === undefined || query.ownerIds.includes(contract.ownerId))
      .filter((contract) => query.nextBillingUntil === undefined
        || (contract.nextBillingDate !== undefined && contract.nextBillingDate <= query.nextBillingUntil))
      .filter((contract) => q === undefined || normalizeSearch(`contrato ${contract.number} ${contract.notes ?? ''}`).includes(q))
      .sort((left, right) => right.number - left.number)
      .slice(query.window?.offset ?? 0, query.window ? query.window.offset + query.window.limit : undefined)
      .map((contract) => {
        const { items, terms: _terms, ...summary } = structuredClone(contract);
        return { ...summary, itemCount: items.length };
      });
  }

  async get(scope: ContractsScope, id: string): Promise<RecurringContract | null> {
    const stored = this.findContract(scope, id);
    return stored ? structuredClone(stored.value) : null;
  }

  async create(tx: InMemoryContractsTransaction, scope: ContractsScope, input: ContractInput, actorId: string): Promise<RecurringContract> {
    this.assertOpen(tx);
    const header = contractHeaderFromInput(input);
    validateContract(header);
    const items = prepareContractItems(input.items ?? []);
    if (this.state.contracts.has(header.id)) throw new ContractError('CONTRACT_ID_DUPLICATE');
    const sameNumber = [...this.state.contracts.values()].some((stored) => this.inScope(stored, scope) && stored.value.number === header.number);
    if (sameNumber) throw new ContractError('CONTRACT_NUMBER_DUPLICATE');
    const now = this.now();
    const contract: RecurringContract = { ...structuredClone(header), items, createdAt: now, updatedAt: now, version: versionAt(now), createdBy: actorId, updatedBy: actorId };
    this.state.contracts.set(contract.id, { ...scope, value: contract });
    return structuredClone(contract);
  }

  async lock(tx: InMemoryContractsTransaction, scope: ContractsScope, id: string): Promise<RecurringContract> {
    this.assertOpen(tx);
    return structuredClone(this.requireContract(scope, id).value);
  }

  async update(tx: InMemoryContractsTransaction, scope: ContractsScope, id: string, patch: ContractPatch, actorId: string): Promise<Change<RecurringContract>> {
    this.assertOpen(tx);
    const stored = this.requireContract(scope, id);
    const before = structuredClone(stored.value);
    const { items, createdAt, updatedAt: _updatedAt, version: _version, createdBy, updatedBy: _updatedBy, ...header } = before;
    const next: ContractHeader = patchContractHeader(header, patch);
    validateContract(next);
    // F2-D3: a mesma tabela de transições do gatilho trg_sales_contracts_guard (migração 001450).
    assertContractTransition(before.status, next.status);
    const nextItems = patch.items === undefined ? items : prepareContractItems(patch.items);
    const now = this.now();
    stored.value = { ...structuredClone(next), items: nextItems, createdAt, createdBy, updatedAt: now, version: versionAt(now), updatedBy: actorId };
    return { before, after: structuredClone(stored.value) };
  }

  async softDelete(tx: InMemoryContractsTransaction, scope: ContractsScope, id: string, actorId: string): Promise<void> {
    this.assertOpen(tx);
    const stored = this.requireContract(scope, id);
    const now = this.now();
    stored.value = { ...stored.value, updatedAt: now, version: versionAt(now), updatedBy: actorId };
    stored.deletedAt = now;
  }

  async listBillings(scope: ContractsScope, contractId: string): Promise<ContractBilling[]> {
    return [...this.state.billings.values()]
      .filter((stored) => this.inScope(stored, scope) && stored.value.contractId === contractId)
      .map((stored) => structuredClone(stored.value))
      .sort((left, right) => left.competence.localeCompare(right.competence));
  }

  async insertBillingOnce(tx: InMemoryContractsTransaction, scope: ContractsScope, input: ContractBillingInput, _actorId: string): Promise<ContractBilling | null> {
    this.assertOpen(tx);
    const billing = billingFromInput(input);
    this.requireContract(scope, billing.contractId);
    if (this.state.billings.has(billing.id)) throw new ContractError('CONTRACT_BILLING_INVALID');
    const exists = [...this.state.billings.values()].some((stored) => this.inScope(stored, scope)
      && stored.value.contractId === billing.contractId && stored.value.competence === billing.competence);
    if (exists) return null;
    const now = this.now();
    const value: ContractBilling = { ...billing, createdAt: now, updatedAt: now };
    this.state.billings.set(value.id, { ...scope, value });
    return structuredClone(value);
  }

  async updateBilling(tx: InMemoryContractsTransaction, scope: ContractsScope, id: string, patch: ContractBillingPatch, _actorId: string): Promise<ContractBilling> {
    this.assertOpen(tx);
    const stored = this.state.billings.get(id);
    if (!stored || !this.inScope(stored, scope)) throw new ContractError('CONTRACT_BILLING_NOT_FOUND');
    const { createdAt, updatedAt: _updatedAt, ...current } = stored.value;
    const next = applyPatch(current, patch);
    validateBilling(next);
    stored.value = { ...next, createdAt, updatedAt: this.now() };
    return structuredClone(stored.value);
  }

  async listAdjustments(scope: ContractsScope, contractId: string): Promise<ContractAdjustmentRecord[]> {
    return [...this.state.adjustments.values()]
      .filter((stored) => this.inScope(stored, scope) && stored.value.contractId === contractId)
      .map((stored) => structuredClone(stored.value))
      .sort((left, right) => left.competence.localeCompare(right.competence));
  }

  async insertAdjustmentOnce(tx: InMemoryContractsTransaction, scope: ContractsScope, input: ContractAdjustmentInput, _actorId: string): Promise<ContractAdjustmentRecord | null> {
    this.assertOpen(tx);
    const adjustment = adjustmentFromInput(input);
    this.requireContract(scope, adjustment.contractId);
    if (this.state.adjustments.has(adjustment.id)) throw new ContractError('CONTRACT_ADJUSTMENT_INVALID');
    const exists = [...this.state.adjustments.values()].some((stored) => this.inScope(stored, scope)
      && stored.value.contractId === adjustment.contractId && stored.value.competence === adjustment.competence);
    if (exists) return null;
    const now = this.now();
    const value: ContractAdjustmentRecord = { ...adjustment, createdAt: now, updatedAt: now, version: versionAt(now) };
    this.state.adjustments.set(value.id, { ...scope, value });
    return structuredClone(value);
  }

  async updateAdjustment(tx: InMemoryContractsTransaction, scope: ContractsScope, id: string, patch: ContractAdjustmentPatch, _actorId: string): Promise<ContractAdjustmentRecord> {
    this.assertOpen(tx);
    const stored = this.state.adjustments.get(id);
    if (!stored || !this.inScope(stored, scope)) throw new ContractError('CONTRACT_ADJUSTMENT_NOT_FOUND');
    const { createdAt, updatedAt: _updatedAt, version: _version, ...current } = stored.value;
    const next = applyPatch(current, patch);
    validateAdjustment(next);
    if (next.accumulatedPercent !== undefined) next.accumulatedPercent = normalizeAccumulated(next.accumulatedPercent);
    const now = this.now();
    stored.value = { ...next, createdAt, updatedAt: now, version: versionAt(now) };
    return structuredClone(stored.value);
  }

  private aliveContracts(scope: ContractsScope): RecurringContract[] {
    return [...this.state.contracts.values()]
      .filter((stored) => this.inScope(stored, scope) && stored.deletedAt === undefined)
      .map((stored) => stored.value);
  }

  private findContract(scope: ContractsScope, id: string): Scoped<RecurringContract> | null {
    const stored = isUuid(id) ? this.state.contracts.get(id) : undefined;
    return stored && this.inScope(stored, scope) && stored.deletedAt === undefined ? stored : null;
  }

  private requireContract(scope: ContractsScope, id: string): Scoped<RecurringContract> {
    const stored = this.findContract(scope, id);
    if (!stored) throw new ContractError('CONTRACT_NOT_FOUND');
    return stored;
  }

  private inScope(stored: { tenantId: string; companyId: string }, scope: ContractsScope): boolean {
    return stored.tenantId === scope.tenantId && stored.companyId === scope.companyId;
  }

  private assertOpen(tx: InMemoryContractsTransaction): void {
    if (this.openTransaction === null || tx !== this.openTransaction) {
      throw new Error('InMemoryContractsRepository: escrita fora da transação aberta');
    }
  }

  /** Relógio estritamente crescente: dois carimbos da mesma transação nunca empatam. */
  private now(): string {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }
}
