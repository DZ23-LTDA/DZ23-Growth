import { randomUUID } from 'node:crypto';

import { compareOpportunities, CRM_DEFAULT_PAGE_SIZE, CRM_MAX_PAGE_SIZE, normalizeCrmSearch, withoutUndefined } from './crm.repository.js';
import { CrmApiError } from './crm.types.js';

import type { CrmPipelinePatch, CrmPosition, CrmRepository, CrmStagePatch } from './crm.repository.js';
import type {
  CrmOpportunity,
  CrmOpportunityPage,
  CrmOpportunityPatch,
  CrmOpportunityQuery,
  CrmPipeline,
  CrmScope,
  CrmStage,
  CrmStageHistoryEntry,
  NewCrmHistoryEntry,
  NewCrmOpportunity,
  NewCrmPipeline,
  NewCrmStage,
} from './crm.types.js';

/** Transação em memória: só vale enquanto `InMemoryCrmRepository.transaction` roda. */
export type InMemoryCrmTransaction = { readonly id: number };

type Stored<T> = { scopeKey: string; deleted: boolean; value: T };
type State = {
  pipelines: Map<string, Stored<Omit<CrmPipeline, 'stages'>>>;
  stages: Map<string, Stored<CrmStage>>;
  opportunities: Map<string, Stored<CrmOpportunity>>;
  history: Array<Stored<CrmStageHistoryEntry>>;
  /** Nome da pessoa vinculada, para a busca (o banco lê da tabela de pessoas no gatilho). */
  partyNames: Map<string, string>;
};

const keyOf = (scope: CrmScope) => JSON.stringify([scope.tenantId, scope.companyId]);

/**
 * F2-C7: funil em memória (app de teste e desenvolvimento sem banco) com o contrato do Postgres:
 * isolamento por empresa, um funil padrão por empresa, nome de funil único, etapa do mesmo funil,
 * perdida com motivo e exclusão lógica. Não confere pessoa, vendedor nem orçamento (o banco confere
 * por FK; o serviço confere antes de gravar). Transações em série; a que falha desfaz o que gravou.
 */
export class InMemoryCrmRepository implements CrmRepository<InMemoryCrmTransaction> {
  private state: State = { pipelines: new Map(), stages: new Map(), opportunities: new Map(), history: [], partyNames: new Map() };
  private queue: Promise<unknown> = Promise.resolve();
  private transactionCount = 0;
  private clock = 0;

  transaction<T>(work: (tx: InMemoryCrmTransaction) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const tx: InMemoryCrmTransaction = Object.freeze({ id: this.transactionCount });
      const snapshot = structuredClone(this.state);
      try {
        return await work(tx);
      } catch (error) {
        this.state = snapshot;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Busca pelo nome da pessoa (no banco, o gatilho lê `parties`). */
  setPartyName(partyId: string, name: string): void {
    this.state.partyNames.set(partyId, name);
  }

  private now(): string {
    this.clock += 1;
    return new Date(Date.UTC(2026, 11, 2, 12, 0, 0) + this.clock).toISOString();
  }

  private pipelinesOf(scope: CrmScope): CrmPipeline[] {
    const scopeKey = keyOf(scope);
    return [...this.state.pipelines.values()]
      .filter((row) => row.scopeKey === scopeKey && !row.deleted)
      .map((row) => ({
        ...structuredClone(row.value),
        stages: [...this.state.stages.values()]
          .filter((stage) => stage.scopeKey === scopeKey && !stage.deleted && stage.value.pipelineId === row.value.id)
          .map((stage) => structuredClone(stage.value))
          .sort((left, right) => left.position - right.position || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)),
      }))
      .sort((left, right) => Number(right.isDefault) - Number(left.isDefault) || left.position - right.position
        || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  }

  async listPipelines(scope: CrmScope): Promise<CrmPipeline[]> {
    return this.pipelinesOf(scope);
  }

  async getPipeline(scope: CrmScope, id: string): Promise<CrmPipeline | null> {
    return this.pipelinesOf(scope).find((pipeline) => pipeline.id === id.toLowerCase()) ?? null;
  }

  async lockPipeline(_tx: InMemoryCrmTransaction, scope: CrmScope, id: string): Promise<CrmPipeline | null> {
    return this.getPipeline(scope, id);
  }

  async insertPipeline(_tx: InMemoryCrmTransaction, scope: CrmScope, pipeline: NewCrmPipeline, _actorId: string, options: { ifAbsent?: boolean } = {}): Promise<boolean> {
    const scopeKey = keyOf(scope);
    const active = this.pipelinesOf(scope);
    const conflict = this.state.pipelines.has(pipeline.id)
      || (pipeline.isDefault && active.some((row) => row.isDefault))
      || active.some((row) => normalizeCrmSearch(row.name) === normalizeCrmSearch(pipeline.name));
    if (conflict) {
      if (options.ifAbsent) return false;
      throw new CrmApiError(this.state.pipelines.has(pipeline.id) ? 'CRM_ID_DUPLICATE' : 'CRM_NAME_DUPLICATE');
    }
    const at = this.now();
    this.state.pipelines.set(pipeline.id, {
      scopeKey,
      deleted: false,
      value: { id: pipeline.id, name: pipeline.name, isDefault: pipeline.isDefault, position: pipeline.position, createdAt: at, updatedAt: at },
    });
    for (const stage of pipeline.stages) this.putStage(scopeKey, stage);
    return true;
  }

  async updatePipeline(_tx: InMemoryCrmTransaction, scope: CrmScope, id: string, patch: CrmPipelinePatch): Promise<void> {
    const row = this.state.pipelines.get(id);
    if (!row || row.scopeKey !== keyOf(scope) || row.deleted) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
    if (patch.name !== undefined && this.pipelinesOf(scope).some((other) => other.id !== id && normalizeCrmSearch(other.name) === normalizeCrmSearch(patch.name!))) {
      throw new CrmApiError('CRM_NAME_DUPLICATE');
    }
    if (patch.name !== undefined) row.value.name = patch.name;
    if (patch.deleted) row.deleted = true;
    row.value.updatedAt = this.now();
  }

  async insertStage(_tx: InMemoryCrmTransaction, scope: CrmScope, stage: NewCrmStage): Promise<void> {
    const pipeline = this.state.pipelines.get(stage.pipelineId);
    if (!pipeline || pipeline.scopeKey !== keyOf(scope)) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
    if (this.state.stages.has(stage.id)) throw new CrmApiError('CRM_ID_DUPLICATE');
    this.putStage(keyOf(scope), stage);
  }

  async updateStage(_tx: InMemoryCrmTransaction, scope: CrmScope, id: string, patch: CrmStagePatch): Promise<void> {
    const row = this.state.stages.get(id);
    if (!row || row.scopeKey !== keyOf(scope) || row.deleted) throw new CrmApiError('CRM_STAGE_NOT_FOUND');
    if (patch.name !== undefined) row.value.name = patch.name;
    if (patch.probabilityBp !== undefined) row.value.probabilityBp = patch.probabilityBp;
    if (patch.position !== undefined) row.value.position = patch.position;
    if (patch.deleted) row.deleted = true;
    row.value.updatedAt = this.now();
  }

  async countOpportunities(_tx: InMemoryCrmTransaction, scope: CrmScope, filter: { pipelineId?: string; stageId?: string }): Promise<number> {
    return this.activeOpportunities(scope).filter((opportunity) => (filter.pipelineId === undefined || opportunity.pipelineId === filter.pipelineId)
      && (filter.stageId === undefined || opportunity.stageId === filter.stageId)).length;
  }

  async listOpportunities(scope: CrmScope, query: CrmOpportunityQuery): Promise<CrmOpportunityPage> {
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return { items: [], total: 0 };
    const tokens = (query.search ?? '').trim().split(/\s+/u).filter(Boolean).slice(0, 8).map((token) => normalizeCrmSearch(token.slice(0, 80)));
    const matches = this.activeOpportunities(scope).filter((opportunity) => {
      if (query.pipelineId !== undefined && opportunity.pipelineId !== query.pipelineId) return false;
      if (query.stageId !== undefined && opportunity.stageId !== query.stageId) return false;
      if (query.salespersonId !== undefined && opportunity.salespersonId !== query.salespersonId) return false;
      if (query.partyId !== undefined && opportunity.partyId !== query.partyId) return false;
      if (query.status !== undefined && opportunity.status !== query.status) return false;
      if (query.ownerIds !== undefined && !query.ownerIds.includes(opportunity.ownerId)) return false;
      if (tokens.length > 0) {
        const text = normalizeCrmSearch([opportunity.title, opportunity.contactName, opportunity.partyId ? this.state.partyNames.get(opportunity.partyId) : undefined].filter(Boolean).join(' '));
        if (!tokens.every((token) => text.includes(token))) return false;
      }
      return true;
    }).sort(compareOpportunities);
    const pageSize = Math.min(Math.max(query.pageSize ?? CRM_DEFAULT_PAGE_SIZE, 1), CRM_MAX_PAGE_SIZE);
    const page = Math.max(query.page ?? 1, 1);
    return { items: matches.slice((page - 1) * pageSize, page * pageSize).map((item) => structuredClone(item)), total: matches.length };
  }

  async getOpportunity(scope: CrmScope, id: string): Promise<CrmOpportunity | null> {
    const row = this.state.opportunities.get(id.toLowerCase());
    if (!row || row.scopeKey !== keyOf(scope) || row.deleted) return null;
    return structuredClone(row.value);
  }

  async lockOpportunity(_tx: InMemoryCrmTransaction, scope: CrmScope, id: string): Promise<CrmOpportunity | null> {
    return this.getOpportunity(scope, id);
  }

  async insertOpportunity(_tx: InMemoryCrmTransaction, scope: CrmScope, opportunity: NewCrmOpportunity): Promise<CrmOpportunity> {
    if (this.state.opportunities.has(opportunity.id)) throw new CrmApiError('CRM_ID_DUPLICATE');
    this.assertStage(scope, opportunity.pipelineId, opportunity.stageId);
    if (opportunity.status === 'perdida' && !opportunity.lostReason) throw new CrmApiError('CRM_INVALID');
    const at = this.now();
    const value = withoutUndefined({ ...opportunity, isDemo: false, createdAt: at, updatedAt: at }) as CrmOpportunity;
    this.state.opportunities.set(opportunity.id, { scopeKey: keyOf(scope), deleted: false, value });
    return structuredClone(value);
  }

  async updateOpportunity(_tx: InMemoryCrmTransaction, scope: CrmScope, id: string, patch: CrmOpportunityPatch): Promise<CrmOpportunity> {
    const row = this.state.opportunities.get(id);
    if (!row || row.scopeKey !== keyOf(scope) || row.deleted) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    const next: Record<string, unknown> = { ...row.value };
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'deleted' || value === undefined) continue;
      if (value === null) delete next[key];
      else next[key] = value;
    }
    const updated = next as unknown as CrmOpportunity;
    this.assertStage(scope, updated.pipelineId, updated.stageId);
    if (updated.status === 'perdida' && !updated.lostReason) throw new CrmApiError('CRM_INVALID');
    updated.updatedAt = this.now();
    row.value = updated;
    if (patch.deleted) row.deleted = true;
    return structuredClone(updated);
  }

  async stageMembers(_tx: InMemoryCrmTransaction, scope: CrmScope, stageId: string): Promise<CrmPosition[]> {
    return this.activeOpportunities(scope).filter((opportunity) => opportunity.stageId === stageId).sort(compareOpportunities)
      .map((opportunity) => ({ id: opportunity.id, position: opportunity.position }));
  }

  async setPositions(_tx: InMemoryCrmTransaction, scope: CrmScope, changes: readonly CrmPosition[]): Promise<void> {
    for (const change of changes) {
      const row = this.state.opportunities.get(change.id);
      if (row && row.scopeKey === keyOf(scope) && !row.deleted) row.value.position = change.position;
    }
  }

  async insertHistory(_tx: InMemoryCrmTransaction, scope: CrmScope, entry: NewCrmHistoryEntry, actorId: string): Promise<void> {
    this.state.history.push({
      scopeKey: keyOf(scope),
      deleted: false,
      value: withoutUndefined({ id: randomUUID(), ...entry, createdAt: this.now(), createdBy: actorId }) as CrmStageHistoryEntry,
    });
  }

  async listHistory(scope: CrmScope, opportunityId: string): Promise<CrmStageHistoryEntry[]> {
    const scopeKey = keyOf(scope);
    return this.state.history.filter((row) => row.scopeKey === scopeKey && row.value.opportunityId === opportunityId).map((row) => structuredClone(row.value));
  }

  private activeOpportunities(scope: CrmScope): CrmOpportunity[] {
    const scopeKey = keyOf(scope);
    return [...this.state.opportunities.values()].filter((row) => row.scopeKey === scopeKey && !row.deleted).map((row) => row.value);
  }

  private putStage(scopeKey: string, stage: NewCrmStage): void {
    const at = this.now();
    this.state.stages.set(stage.id, { scopeKey, deleted: false, value: { ...stage, createdAt: at, updatedAt: at } });
  }

  /** FK (pipeline_id, stage_id): a etapa existe, é da empresa e do mesmo funil. */
  private assertStage(scope: CrmScope, pipelineId: string, stageId: string): void {
    const stage = this.state.stages.get(stageId);
    if (!stage || stage.scopeKey !== keyOf(scope) || stage.value.pipelineId !== pipelineId) throw new CrmApiError('CRM_STAGE_INVALID');
  }
}
