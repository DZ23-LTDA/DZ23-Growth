import { createHash, randomUUID } from 'node:crypto';

import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { DrizzlePricingRepository } from '../pricing/pricing.repository.js';
import { DrizzleCrmRepository, isCrmUuid } from './crm.repository.js';
import { InMemoryCrmRepository } from './in-memory-crm.repository.js';
import {
  CRM_DEFAULT_PIPELINE_NAME,
  CRM_DEFAULT_STAGES,
  CRM_LIMITS,
  CRM_PROPOSAL_STAGE_NAME,
  CRM_STAGE_KINDS,
  CrmApiError,
} from './crm.types.js';

import type { PartyReach } from '../parties/party-reach.js';
import type { SalesDocument } from '../../../shared/src/sales.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PartiesRepository } from '../parties/parties.types.js';
import type { PricingRepository } from '../pricing/pricing.repository.js';
import type { SalesContext, SalesDocumentCommand, SalesItemCommand, SalesService } from '../sales/sales.service.js';
import type { SalesRepository, SalesScope } from '../sales/sales.types.js';
import type { CrmPosition, CrmRepository } from './crm.repository.js';
import type { InMemoryCrmTransaction } from './in-memory-crm.repository.js';
import type {
  CrmOpportunity,
  CrmOpportunityPage,
  CrmOpportunityPatch,
  CrmOpportunityQuery,
  CrmOpportunityStatus,
  CrmPipeline,
  CrmScope,
  CrmStage,
  CrmStageHistoryEntry,
  CrmStageKind,
  NewCrmHistoryEntry,
  NewCrmOpportunity,
  NewCrmPipeline,
  NewCrmStage,
} from './crm.types.js';

/**
 * F2-C7: serviço do funil (CRM). Não conhece HTTP: a rota monta o `CrmContext` (empresa da sessão,
 * quem age, a trilha e a checagem de dono do perfil em `sales`). Toda escrita grava a trilha na
 * mesma transação (falha da trilha desfaz a escrita).
 *
 * Orçamento pelo funil: sai pelo `SalesService` da C4 (porta `CrmQuoteGateway`), FORA da transação
 * do funil — o serviço de vendas abre a dele e lê pessoa/item/preço com conexões próprias; segurar a
 * transação do funil enquanto isso prenderia duas conexões do pool por pedido. Depois, uma transação
 * curta vincula o orçamento e move para "Proposta". Orçamento convertido em venda marca a
 * oportunidade como ganha na leitura (consulta às vendas, sem acoplar a C4 ao funil).
 */

/* ------------------------------------------------------------------------------------------------
 * Unidade de trabalho e portas
 * ---------------------------------------------------------------------------------------------- */

export interface CrmStore<Tx = unknown> {
  readonly repository: CrmRepository<Tx>;
  /** Abre a transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, trilha junto. */
  transaction<T>(scope: CrmScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** A transação do Postgres para a trilha gravar junto; na memória, nenhuma. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function drizzleCrmStore(database: DatabaseService, repository: CrmRepository<DatabaseTransaction> = new DrizzleCrmRepository(database)): CrmStore<DatabaseTransaction> {
  return {
    repository,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryCrmStore = CrmStore<InMemoryCrmTransaction> & { readonly repository: InMemoryCrmRepository };

/** App de teste e desenvolvimento sem banco: transações em série; a que falha desfaz. */
export function inMemoryCrmStore(repository = new InMemoryCrmRepository()): InMemoryCrmStore {
  return {
    repository,
    transaction: (_scope, work) => repository.transaction(work),
    auditTransaction: () => undefined,
  };
}

/** Leituras de outros domínios que a oportunidade confere (pessoa e vendedor). */
export interface CrmLookups {
  parties: Pick<PartiesRepository<unknown>, 'get'>;
  pricing: Pick<PricingRepository<unknown>, 'getSalesperson'>;
}

export function postgresCrmLookups(database: DatabaseService): CrmLookups {
  return {
    parties: new DrizzlePartiesRepository(database),
    pricing: new DrizzlePricingRepository(database) as unknown as CrmLookups['pricing'],
  };
}

export type CrmQuoteInput = SalesDocumentCommand & { kind: 'orcamento'; idempotencyKey: string; origin: 'funil' };

/** Porta para as vendas (C4): gerar o orçamento e ler o que aconteceu com ele. */
export interface CrmQuoteGateway {
  createQuote(context: SalesContext, input: CrmQuoteInput): Promise<SalesDocument>;
  getDocument(scope: SalesScope, id: string): Promise<SalesDocument | null>;
  /** Venda confirmada gerada do orçamento (direto ou pelo pedido faturado); senão `null`. */
  wonSale(scope: SalesScope, quoteId: string): Promise<SalesDocument | null>;
}

export function salesQuoteGateway(service: SalesService<unknown>, repository: Pick<SalesRepository<unknown>, 'get' | 'findActiveBySource'>): CrmQuoteGateway {
  return {
    createQuote: (context, input) => service.create(context, input),
    getDocument: (scope, id) => repository.get(scope, id),
    wonSale: async (scope, quoteId) => {
      const direct = await repository.findActiveBySource(scope, quoteId, 'venda');
      if (direct?.status === 'confirmada') return direct;
      const order = await repository.findActiveBySource(scope, quoteId, 'pedido');
      if (order?.status !== 'faturado') return null;
      const invoiced = await repository.findActiveBySource(scope, order.id, 'venda');
      return invoiced?.status === 'confirmada' ? invoiced : null;
    },
  };
}

export type CrmRecordAction = 'view' | 'create' | 'edit' | 'delete';
export type CrmAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export interface CrmContext {
  scope: CrmScope;
  actorId: string;
  audit: CrmAuditWriter;
  /** Perfil (recurso `sales`) sobre o dono da oportunidade; lança 403/404 quando não pode. */
  /** `destination`: a conferência é de quem vai RECEBER a oportunidade (a pessoa já vê a oportunidade), não de um registro lido. */
  authorize: (ownerId: string, action: CrmRecordAction, destination?: boolean) => void;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach;
  /** Contexto de vendas para gerar o orçamento pelo funil (`SalesService.create`). */
  sales?: SalesContext;
}

export type CrmServiceOptions<Tx> = {
  store: CrmStore<Tx>;
  lookups: CrmLookups;
  quotes: CrmQuoteGateway;
  now?: () => Date;
};

/* ------------------------------------------------------------------------------------------------
 * Entrada (já passou pelo zod da rota; o serviço confere de novo para quem chama direto)
 * ---------------------------------------------------------------------------------------------- */

export interface CrmStageInput { name: string; kind: CrmStageKind; probabilityBp?: number }
export interface CrmPipelineInput { name: string; stages?: CrmStageInput[] }
export interface CrmStageCreateInput extends CrmStageInput { pipelineId: string; position?: number }

export interface CrmOpportunityInput {
  pipelineId?: string;
  stageId?: string;
  partyId?: string;
  contactName?: string;
  title: string;
  valueCents?: number;
  expectedCloseDate?: string;
  salespersonId?: string;
  notes?: string;
  lostReason?: string;
  idempotencyKey?: string;
}

export type CrmOpportunityUpdate = {
  title?: string;
  valueCents?: number;
  partyId?: string | null;
  contactName?: string | null;
  expectedCloseDate?: string | null;
  salespersonId?: string | null;
  notes?: string | null;
};

export interface CrmMoveInput { stageId: string; position?: number; lostReason?: string }

export interface CrmQuoteRequest {
  idempotencyKey: string;
  items: SalesItemCommand[];
  priceListId?: string;
  validUntil?: string;
  notes?: string;
}

export interface CrmQuoteResult { opportunity: CrmOpportunity; quote: SalesDocument }

/** Id derivado de inquilino + empresa + quem age + o que se faz + chave (a PK garante "um por chave"). */
export function crmIdempotentId(scope: CrmScope, actorId: string, purpose: string, key: string): string {
  const hex = createHash('sha256')
    .update(`f2-c7:crm\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${purpose}\u0000${key}`)
    .digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SYSTEM = 'system:crm';

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class CrmService<Tx = unknown> {
  private readonly store: CrmStore<Tx>;
  private readonly lookups: CrmLookups;
  private readonly quotes: CrmQuoteGateway;
  private readonly now: () => Date;

  constructor(options: CrmServiceOptions<Tx>) {
    this.store = options.store;
    this.lookups = options.lookups;
    this.quotes = options.quotes;
    this.now = options.now ?? (() => new Date());
  }

  private get repository(): CrmRepository<Tx> {
    return this.store.repository;
  }

  /* ----------------------------------- Funis e etapas ----------------------------------------- */

  /** Funis da empresa; o padrão (5 etapas de hoje) nasce na primeira leitura, uma vez só. */
  async listPipelines(context: CrmContext): Promise<CrmPipeline[]> {
    const { scope } = context;
    const existing = await this.repository.listPipelines(scope);
    if (existing.length > 0) return existing;
    const pipeline = defaultPipeline(scope);
    await this.store.transaction(scope, async (tx) => {
      const inserted = await this.repository.insertPipeline(tx, scope, pipeline, context.actorId, { ifAbsent: true });
      if (!inserted) return;
      await context.audit({
        action: 'crm.pipeline.create_default',
        resource: 'crm_pipelines',
        recordId: pipeline.id,
        summary: `Funil padrão "${pipeline.name}" criado com ${pipeline.stages.length} etapas`,
        after: { name: pipeline.name, stages: pipeline.stages.map((stage) => stage.name) },
        scope,
      }, this.store.auditTransaction(tx));
    });
    return this.repository.listPipelines(scope);
  }

  async createPipeline(context: CrmContext, input: CrmPipelineInput): Promise<CrmPipeline> {
    const { scope, actorId } = context;
    const pipelines = await this.listPipelines(context);
    if (pipelines.length >= CRM_LIMITS.maxPipelines) throw new CrmApiError('CRM_PIPELINE_LIMIT');
    const name = requiredText(input.name, CRM_LIMITS.maxNameLength);
    const id = randomUUID();
    const stagesInput = input.stages ?? CRM_DEFAULT_STAGES.map((stage) => ({ ...stage }));
    if (stagesInput.length === 0 || stagesInput.length > CRM_LIMITS.maxStagesPerPipeline) throw new CrmApiError('CRM_INVALID');
    const stages = stagesInput.map((stage, position) => stageDraft(id, stage, position));
    assertKinds(stages);
    const pipeline: NewCrmPipeline = { id, name, isDefault: false, position: Math.max(...pipelines.map((row) => row.position)) + 1, stages };
    await this.store.transaction(scope, async (tx) => {
      await this.repository.insertPipeline(tx, scope, pipeline, actorId);
      await context.audit({
        action: 'crm.pipeline.create',
        resource: 'crm_pipelines',
        recordId: id,
        summary: `Funil "${name}" criado com ${stages.length} etapas`,
        after: { name, stages: stages.map((stage) => stage.name) },
        scope,
      }, this.store.auditTransaction(tx));
    });
    return this.pipelineOrThrow(scope, id);
  }

  async updatePipeline(context: CrmContext, id: string, input: { name?: string }): Promise<CrmPipeline> {
    if (input.name === undefined) throw new CrmApiError('CRM_PATCH_EMPTY');
    const name = requiredText(input.name, CRM_LIMITS.maxNameLength);
    const { scope, actorId } = context;
    await this.store.transaction(scope, async (tx) => {
      const current = await this.repository.lockPipeline(tx, scope, id);
      if (!current) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
      await this.repository.updatePipeline(tx, scope, current.id, { name }, actorId);
      await context.audit({
        action: 'crm.pipeline.update',
        resource: 'crm_pipelines',
        recordId: current.id,
        summary: `Funil "${current.name}" renomeado para "${name}"`,
        before: { name: current.name },
        after: { name },
        scope,
      }, this.store.auditTransaction(tx));
    });
    return this.pipelineOrThrow(scope, id);
  }

  async deletePipeline(context: CrmContext, id: string): Promise<void> {
    const { scope, actorId } = context;
    await this.store.transaction(scope, async (tx) => {
      const current = await this.repository.lockPipeline(tx, scope, id);
      if (!current) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
      if (current.isDefault) throw new CrmApiError('CRM_PIPELINE_IS_DEFAULT');
      if (await this.repository.countOpportunities(tx, scope, { pipelineId: current.id }) > 0) throw new CrmApiError('CRM_PIPELINE_NOT_EMPTY');
      await this.repository.updatePipeline(tx, scope, current.id, { deleted: true }, actorId);
      await context.audit({
        action: 'crm.pipeline.delete',
        resource: 'crm_pipelines',
        recordId: current.id,
        summary: `Funil "${current.name}" excluído`,
        before: { name: current.name },
        scope,
      }, this.store.auditTransaction(tx));
    });
  }

  async createStage(context: CrmContext, input: CrmStageCreateInput): Promise<CrmStage> {
    const { scope, actorId } = context;
    if (!isCrmUuid(input.pipelineId)) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
    const id = randomUUID();
    await this.store.transaction(scope, async (tx) => {
      const pipeline = await this.repository.lockPipeline(tx, scope, input.pipelineId);
      if (!pipeline) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
      if (pipeline.stages.length >= CRM_LIMITS.maxStagesPerPipeline) throw new CrmApiError('CRM_STAGE_LIMIT');
      const index = clampIndex(input.position, pipeline.stages.length);
      const draft = stageDraft(pipeline.id, input, index);
      await this.repository.insertStage(tx, scope, { ...draft, id }, actorId);
      const order = [...pipeline.stages.map((stage) => stage.id)];
      order.splice(index, 0, id);
      await this.renumberStages(tx, scope, pipeline.stages, order, actorId, id);
      await context.audit({
        action: 'crm.stage.create',
        resource: 'crm_stages',
        recordId: id,
        summary: `Etapa "${draft.name}" criada no funil "${pipeline.name}"`,
        after: { pipelineId: pipeline.id, name: draft.name, kind: draft.kind, probabilityBp: draft.probabilityBp, position: index },
        scope,
      }, this.store.auditTransaction(tx));
    });
    const pipeline = await this.pipelineOrThrow(scope, input.pipelineId);
    return pipeline.stages.find((stage) => stage.id === id)!;
  }

  async updateStage(context: CrmContext, id: string, input: { name?: string; probabilityBp?: number }): Promise<CrmStage> {
    if (input.name === undefined && input.probabilityBp === undefined) throw new CrmApiError('CRM_PATCH_EMPTY');
    const name = input.name === undefined ? undefined : requiredText(input.name, CRM_LIMITS.maxNameLength);
    if (input.probabilityBp !== undefined) assertProbability(input.probabilityBp);
    const { scope, actorId } = context;
    const owner = await this.pipelineOfStage(scope, id);
    let updated: CrmStage | undefined;
    await this.store.transaction(scope, async (tx) => {
      const pipeline = await this.repository.lockPipeline(tx, scope, owner.id);
      const stage = pipeline?.stages.find((candidate) => candidate.id === id.toLowerCase());
      if (!pipeline || !stage) throw new CrmApiError('CRM_STAGE_NOT_FOUND');
      const change = withoutUndefined({ name, probabilityBp: input.probabilityBp }) as { name?: string; probabilityBp?: number };
      await this.repository.updateStage(tx, scope, stage.id, change, actorId);
      const next: CrmStage = { ...stage, ...change };
      updated = next;
      await context.audit({
        action: 'crm.stage.update',
        resource: 'crm_stages',
        recordId: stage.id,
        summary: `Etapa "${stage.name}" alterada`,
        before: { name: stage.name, probabilityBp: stage.probabilityBp },
        after: { name: next.name, probabilityBp: next.probabilityBp },
        scope,
      }, this.store.auditTransaction(tx));
    });
    const pipeline = await this.pipelineOrThrow(scope, owner.id);
    return pipeline.stages.find((stage) => stage.id === updated!.id)!;
  }

  /** Só etapa vazia; o funil fica com ao menos uma etapa aberta, uma de ganho e uma de perda. */
  async deleteStage(context: CrmContext, id: string): Promise<void> {
    const { scope, actorId } = context;
    const owner = await this.pipelineOfStage(scope, id);
    await this.store.transaction(scope, async (tx) => {
      const pipeline = await this.repository.lockPipeline(tx, scope, owner.id);
      const stage = pipeline?.stages.find((candidate) => candidate.id === id.toLowerCase());
      if (!pipeline || !stage) throw new CrmApiError('CRM_STAGE_NOT_FOUND');
      if (await this.repository.countOpportunities(tx, scope, { stageId: stage.id }) > 0) throw new CrmApiError('STAGE_NOT_EMPTY');
      const remaining = pipeline.stages.filter((candidate) => candidate.id !== stage.id);
      if (!remaining.some((candidate) => candidate.kind === stage.kind)) throw new CrmApiError('CRM_STAGE_KIND_REQUIRED');
      await this.repository.updateStage(tx, scope, stage.id, { deleted: true }, actorId);
      await this.renumberStages(tx, scope, remaining, remaining.map((candidate) => candidate.id), actorId);
      await context.audit({
        action: 'crm.stage.delete',
        resource: 'crm_stages',
        recordId: stage.id,
        summary: `Etapa "${stage.name}" excluída do funil "${pipeline.name}"`,
        before: { pipelineId: pipeline.id, name: stage.name, kind: stage.kind },
        scope,
      }, this.store.auditTransaction(tx));
    });
  }

  /** Nova ordem das etapas: todas as etapas do funil, uma vez cada. */
  async reorderStages(context: CrmContext, pipelineId: string, positions: readonly string[]): Promise<CrmPipeline> {
    const { scope, actorId } = context;
    const order = positions.map((id) => String(id).toLowerCase());
    await this.store.transaction(scope, async (tx) => {
      const pipeline = await this.repository.lockPipeline(tx, scope, pipelineId);
      if (!pipeline) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
      const current = pipeline.stages.map((stage) => stage.id);
      if (order.length !== current.length || new Set(order).size !== order.length || !order.every((id) => current.includes(id))) {
        throw new CrmApiError('CRM_STAGE_ORDER_MISMATCH');
      }
      await this.renumberStages(tx, scope, pipeline.stages, order, actorId);
      await context.audit({
        action: 'crm.stage.reorder',
        resource: 'crm_pipelines',
        recordId: pipeline.id,
        summary: `Etapas do funil "${pipeline.name}" reordenadas`,
        before: { order: current },
        after: { order },
        scope,
      }, this.store.auditTransaction(tx));
    });
    return this.pipelineOrThrow(scope, pipelineId);
  }

  /* ----------------------------------- Oportunidades ------------------------------------------ */

  /** Lista (filtros e "só os seus" já no `query`); orçamento convertido em venda vira ganha aqui. */
  async listOpportunities(context: CrmContext, query: CrmOpportunityQuery): Promise<CrmOpportunityPage> {
    const page = await this.repository.listOpportunities(context.scope, query);
    const items = await this.syncWon(context, page.items);
    return { items, total: page.total };
  }

  async getOpportunity(context: CrmContext, id: string): Promise<{ opportunity: CrmOpportunity; history: CrmStageHistoryEntry[] }> {
    const found = await this.repository.getOpportunity(context.scope, id);
    if (!found) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(found.ownerId, 'view');
    const [opportunity] = await this.syncWon(context, [found]);
    const history = await this.repository.listHistory(context.scope, found.id);
    return { opportunity: opportunity!, history };
  }

  async createOpportunity(context: CrmContext, input: CrmOpportunityInput): Promise<CrmOpportunity> {
    const { scope, actorId } = context;
    const id = input.idempotencyKey ? crmIdempotentId(scope, actorId, 'opportunity', input.idempotencyKey) : randomUUID();
    if (input.idempotencyKey) {
      const replay = await this.repository.getOpportunity(scope, id);
      if (replay) {
        context.authorize(replay.ownerId, 'view');
        return replay;
      }
    }
    const title = requiredText(input.title, CRM_LIMITS.maxTitleLength);
    const contactName = optionalText(input.contactName, CRM_LIMITS.maxTitleLength);
    const notes = optionalText(input.notes, CRM_LIMITS.maxTextLength);
    const valueCents = input.valueCents ?? 0;
    assertCents(valueCents);
    if (input.expectedCloseDate !== undefined) assertDate(input.expectedCloseDate);

    const pipelines = await this.listPipelines(context);
    const { pipeline, stage } = placement(pipelines, input.pipelineId, input.stageId);
    const closing = closingFields(stage.kind, input.lostReason, undefined, this.now());
    if (input.partyId !== undefined) await this.party(scope, input.partyId, context.reachesParty);
    const salesperson = input.salespersonId === undefined ? null : await this.salesperson(scope, input.salespersonId);
    const ownerId = salesperson?.userId ?? actorId;
    context.authorize(ownerId, 'create');

    try {
      return await this.store.transaction(scope, async (tx) => {
        await this.lockStage(tx, scope, pipeline.id, stage.id);
        const members = await this.repository.stageMembers(tx, scope, stage.id);
        const draft = withoutUndefined({
          id,
          pipelineId: pipeline.id,
          stageId: stage.id,
          partyId: input.partyId?.toLowerCase(),
          contactName,
          title,
          valueCents,
          expectedCloseDate: input.expectedCloseDate,
          salespersonId: salesperson?.id,
          ownerId,
          status: closing.status,
          lostReason: closing.lostReason ?? undefined,
          wonAt: closing.wonAt ?? undefined,
          lostAt: closing.lostAt ?? undefined,
          position: members.length === 0 ? 0 : Math.max(...members.map((member) => member.position)) + 1,
          notes,
        }) as NewCrmOpportunity;
        const created = await this.repository.insertOpportunity(tx, scope, draft, actorId);
        await this.repository.insertHistory(tx, scope, { opportunityId: created.id, toStageId: stage.id, toStatus: created.status }, actorId);
        await context.audit({
          action: 'crm.opportunity.create',
          resource: 'crm_opportunities',
          recordId: created.id,
          summary: `Oportunidade "${created.title}" criada na etapa "${stage.name}"`,
          after: snapshot(created),
          scope,
        }, this.store.auditTransaction(tx));
        return created;
      });
    } catch (error) {
      if (input.idempotencyKey && error instanceof CrmApiError && error.code === 'CRM_ID_DUPLICATE') {
        const winner = await this.repository.getOpportunity(scope, id);
        if (winner) return winner;
      }
      throw error;
    }
  }

  async updateOpportunity(context: CrmContext, id: string, input: CrmOpportunityUpdate): Promise<CrmOpportunity> {
    const fields = Object.entries(input).filter(([, value]) => value !== undefined);
    if (fields.length === 0) throw new CrmApiError('CRM_PATCH_EMPTY');
    const { scope, actorId } = context;
    const seen = await this.repository.getOpportunity(scope, id);
    if (!seen) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(seen.ownerId, 'edit');

    const patch: CrmOpportunityPatch = {};
    if (input.title !== undefined) patch.title = requiredText(input.title, CRM_LIMITS.maxTitleLength);
    if (input.valueCents !== undefined) {
      assertCents(input.valueCents);
      patch.valueCents = input.valueCents;
    }
    if (input.contactName !== undefined) patch.contactName = input.contactName === null ? null : optionalText(input.contactName, CRM_LIMITS.maxTitleLength) ?? null;
    if (input.notes !== undefined) patch.notes = input.notes === null ? null : optionalText(input.notes, CRM_LIMITS.maxTextLength) ?? null;
    if (input.expectedCloseDate !== undefined) {
      if (input.expectedCloseDate !== null) assertDate(input.expectedCloseDate);
      patch.expectedCloseDate = input.expectedCloseDate;
    }
    if (input.partyId !== undefined) {
      if (input.partyId !== null) await this.party(scope, input.partyId, input.partyId.toLowerCase() === seen.partyId?.toLowerCase() ? undefined : context.reachesParty);
      patch.partyId = input.partyId === null ? null : input.partyId.toLowerCase();
    }
    if (input.salespersonId !== undefined) {
      if (input.salespersonId === null) {
        patch.salespersonId = null;
      } else {
        const salesperson = await this.salesperson(scope, input.salespersonId);
        patch.salespersonId = salesperson.id;
        if (salesperson.userId && salesperson.userId !== seen.ownerId) {
          context.authorize(salesperson.userId, 'edit', true);
          patch.ownerId = salesperson.userId;
        }
      }
    }

    return this.store.transaction(scope, async (tx) => {
      const current = await this.lockVisible(tx, context, id, 'edit');
      const after = await this.repository.updateOpportunity(tx, scope, current.id, patch, actorId);
      await context.audit({
        action: 'crm.opportunity.update',
        resource: 'crm_opportunities',
        recordId: current.id,
        summary: `Oportunidade "${after.title}" alterada`,
        before: snapshot(current),
        after: snapshot(after),
        scope,
      }, this.store.auditTransaction(tx));
      return after;
    });
  }

  async deleteOpportunity(context: CrmContext, id: string): Promise<void> {
    const { scope, actorId } = context;
    const seen = await this.repository.getOpportunity(scope, id);
    if (!seen) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(seen.ownerId, 'delete');
    await this.store.transaction(scope, async (tx) => {
      const current = await this.lockVisible(tx, context, id, 'delete');
      await this.repository.updateOpportunity(tx, scope, current.id, { deleted: true }, actorId);
      await context.audit({
        action: 'crm.opportunity.delete',
        resource: 'crm_opportunities',
        recordId: current.id,
        summary: `Oportunidade "${current.title}" excluída`,
        before: snapshot(current),
        scope,
      }, this.store.auditTransaction(tx));
    });
  }

  /** Move para a etapa (de qualquer funil da empresa) na posição pedida; o tipo da etapa decide o estado. */
  async moveOpportunity(context: CrmContext, id: string, input: CrmMoveInput): Promise<CrmOpportunity> {
    const { scope } = context;
    const seen = await this.repository.getOpportunity(scope, id);
    if (!seen) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(seen.ownerId, 'edit');
    const pipelines = await this.repository.listPipelines(scope);
    const { pipeline, stage } = placement(pipelines, undefined, input.stageId);
    return this.store.transaction(scope, (tx) => this.relocate(tx, context, id, pipeline, stage, {
      ...(input.position !== undefined ? { position: input.position } : {}),
      ...(input.lostReason !== undefined ? { lostReason: input.lostReason } : {}),
      action: 'crm.opportunity.move',
    }));
  }

  /** Ganha: vai para a etapa de ganho do funil. Já ganha: devolve como está. */
  async win(context: CrmContext, id: string): Promise<CrmOpportunity> {
    return this.closeAs(context, id, 'ganha', undefined);
  }

  /** Perdida com motivo (obrigatório): vai para a etapa de perda do funil. */
  async lose(context: CrmContext, id: string, input: { reason?: string }): Promise<CrmOpportunity> {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length === 0) throw new CrmApiError('OPPORTUNITY_LOST_REASON_REQUIRED');
    if (reason.length > CRM_LIMITS.maxReasonLength) throw new CrmApiError('CRM_INVALID');
    return this.closeAs(context, id, 'perdida', reason);
  }

  /**
   * Orçamento (origem `funil`) com a pessoa e o vendedor da oportunidade, pelo `SalesService`, FORA
   * da transação do funil; depois vincula e move para "Proposta". Já vinculado: devolve o mesmo.
   * A chave de vendas é fixa por oportunidade: cliques repetidos (mesmo com outra chave) do mesmo
   * usuário caem no mesmo orçamento.
   */
  async createQuote(context: CrmContext, id: string, input: CrmQuoteRequest): Promise<CrmQuoteResult> {
    const { scope, actorId } = context;
    const salesContext = context.sales;
    if (!salesContext) throw new Error('CRM_SALES_CONTEXT_REQUIRED');
    const seen = await this.repository.getOpportunity(scope, id);
    if (!seen) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(seen.ownerId, 'edit');
    if (seen.quoteId) return { opportunity: seen, quote: await this.linkedQuote(context, seen.quoteId) };
    if (seen.status !== 'aberta') throw new CrmApiError('OPPORTUNITY_CLOSED');
    if (!seen.partyId) throw new CrmApiError('OPPORTUNITY_PARTY_REQUIRED');
    if (!Array.isArray(input.items) || input.items.length === 0) throw new CrmApiError('OPPORTUNITY_QUOTE_ITEMS_REQUIRED');

    const quote = await this.quotes.createQuote(salesContext, withoutUndefined({
      kind: 'orcamento' as const,
      origin: 'funil' as const,
      idempotencyKey: `crm-quote:${seen.id}`,
      partyId: seen.partyId,
      salespersonId: seen.salespersonId,
      opportunityId: seen.id,
      items: input.items,
      priceListId: input.priceListId,
      validUntil: input.validUntil,
      notes: input.notes,
    }) as CrmQuoteInput);

    const pipelines = await this.repository.listPipelines(scope);
    const linked = await this.store.transaction(scope, async (tx) => {
      const current = await this.lockVisible(tx, context, id, 'edit');
      if (current.quoteId) return { opportunity: current, created: false };
      const pipeline = pipelines.find((candidate) => candidate.id === current.pipelineId);
      const proposal = pipeline?.stages.find((stage) => normalize(stage.name) === normalize(CRM_PROPOSAL_STAGE_NAME) && stage.kind === 'aberta');
      const from = pipeline?.stages.find((stage) => stage.id === current.stageId);
      const advance = proposal && from && current.status === 'aberta' && from.position < proposal.position ? proposal : undefined;
      const patch: CrmOpportunityPatch = { quoteId: quote.id };
      if (advance) {
        const members = await this.repository.stageMembers(tx, scope, advance.id);
        patch.stageId = advance.id;
        patch.position = members.length === 0 ? 0 : Math.max(...members.map((member) => member.position)) + 1;
      }
      const after = await this.repository.updateOpportunity(tx, scope, current.id, patch, actorId);
      if (advance) {
        await this.repository.insertHistory(tx, scope, {
          opportunityId: current.id, fromStageId: current.stageId, toStageId: advance.id, fromStatus: current.status, toStatus: after.status,
          reason: `Orçamento nº ${quote.number} gerado pelo funil`,
        }, actorId);
      }
      await context.audit({
        action: 'crm.opportunity.quote',
        resource: 'crm_opportunities',
        recordId: current.id,
        summary: `Orçamento nº ${quote.number} gerado para a oportunidade "${current.title}"`,
        before: { stageId: current.stageId, quoteId: null },
        after: { stageId: after.stageId, quoteId: quote.id, quoteNumber: quote.number },
        scope,
      }, this.store.auditTransaction(tx));
      return { opportunity: after, created: true };
    });
    if (linked.created || linked.opportunity.quoteId === quote.id) return { opportunity: linked.opportunity, quote };
    // Outra pessoa vinculou outro orçamento ao mesmo tempo: devolve o vinculado.
    return { opportunity: linked.opportunity, quote: await this.linkedQuote(context, linked.opportunity.quoteId!) };
  }

  /* ---------------------------------------------------------------------------------------------- */

  private async closeAs(context: CrmContext, id: string, status: 'ganha' | 'perdida', reason: string | undefined): Promise<CrmOpportunity> {
    const { scope } = context;
    const seen = await this.repository.getOpportunity(scope, id);
    if (!seen) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(seen.ownerId, 'edit');
    if (seen.status === status && (status === 'ganha' || seen.lostReason === reason)) return seen;
    const pipeline = await this.repository.getPipeline(scope, seen.pipelineId);
    const stage = pipeline?.stages.find((candidate) => candidate.kind === status);
    if (!pipeline || !stage) throw new CrmApiError('CRM_STAGE_KIND_REQUIRED');
    return this.store.transaction(scope, (tx) => this.relocate(tx, context, id, pipeline, stage, {
      ...(reason !== undefined ? { lostReason: reason } : {}),
      action: status === 'ganha' ? 'crm.opportunity.win' : 'crm.opportunity.lose',
    }));
  }

  /** Na transação: trava, confere o dono, reposiciona na etapa, grava histórico e trilha. */
  private async relocate(
    tx: Tx,
    context: CrmContext,
    id: string,
    pipeline: CrmPipeline,
    stage: CrmStage,
    options: { position?: number; lostReason?: string; reason?: string; action: string },
  ): Promise<CrmOpportunity> {
    const { scope, actorId } = context;
    // F2-FIX9: funil travado ANTES da oportunidade (mesma ordem da exclusão de etapa/funil) e etapa
    // reconferida: a etapa lida fora da transação pode ter sido excluída nesse meio-tempo.
    await this.lockStage(tx, scope, pipeline.id, stage.id);
    const current = await this.lockVisible(tx, context, id, 'edit');
    const closing = closingFields(stage.kind, options.lostReason, current, this.now());
    const members = (await this.repository.stageMembers(tx, scope, stage.id)).filter((member) => member.id !== current.id);
    const index = clampIndex(options.position, members.length);
    const order = [...members.map((member) => member.id)];
    order.splice(index, 0, current.id);
    const changes: CrmPosition[] = [];
    order.forEach((memberId, position) => {
      if (memberId === current.id) return;
      const member = members.find((candidate) => candidate.id === memberId)!;
      if (member.position !== position) changes.push({ id: memberId, position });
    });
    await this.repository.setPositions(tx, scope, changes, actorId);
    const after = await this.repository.updateOpportunity(tx, scope, current.id, {
      pipelineId: pipeline.id,
      stageId: stage.id,
      position: index,
      status: closing.status,
      lostReason: closing.lostReason,
      wonAt: closing.wonAt,
      lostAt: closing.lostAt,
    }, actorId);
    if (current.stageId !== after.stageId || current.status !== after.status) {
      await this.repository.insertHistory(tx, scope, withoutUndefined({
        opportunityId: current.id,
        fromStageId: current.stageId,
        toStageId: after.stageId,
        fromStatus: current.status,
        toStatus: after.status,
        reason: options.reason ?? (after.status === 'perdida' ? after.lostReason : undefined),
      }) as NewCrmHistoryEntry, actorId);
    }
    await context.audit({
      action: options.action,
      resource: 'crm_opportunities',
      recordId: current.id,
      summary: `Oportunidade "${current.title}" na etapa "${stage.name}"${after.status === current.status ? '' : ` (${after.status})`}`,
      before: { pipelineId: current.pipelineId, stageId: current.stageId, status: current.status, position: current.position },
      after: withoutUndefined({ pipelineId: after.pipelineId, stageId: after.stageId, status: after.status, position: after.position, lostReason: after.lostReason }),
      scope,
    }, this.store.auditTransaction(tx));
    return after;
  }

  /**
   * Oportunidades abertas com orçamento convertido em venda confirmada viram ganhas (uma vez):
   * as vendas são lidas antes; a transação só grava e reconfere com a linha travada.
   */
  private async syncWon(context: CrmContext, opportunities: CrmOpportunity[]): Promise<CrmOpportunity[]> {
    const candidates = opportunities.filter((opportunity) => opportunity.status === 'aberta' && opportunity.quoteId);
    if (candidates.length === 0) return opportunities;
    const won: Array<{ opportunity: CrmOpportunity; sale: SalesDocument }> = [];
    for (const opportunity of candidates) {
      const sale = await this.quotes.wonSale(context.scope, opportunity.quoteId!);
      if (sale) won.push({ opportunity, sale });
    }
    if (won.length === 0) return opportunities;
    const pipelines = await this.repository.listPipelines(context.scope);
    const updated = new Map<string, CrmOpportunity>();
    await this.store.transaction(context.scope, async (tx) => {
      for (const { opportunity, sale } of won) {
        // F2-FIX9: funil antes da oportunidade (a ordem do `relocate` e da exclusão de etapa).
        if (!(await this.repository.lockPipeline(tx, context.scope, opportunity.pipelineId))) continue;
        const current = await this.repository.lockOpportunity(tx, context.scope, opportunity.id);
        if (!current || current.status !== 'aberta' || current.quoteId !== opportunity.quoteId || current.pipelineId !== opportunity.pipelineId) continue;
        const pipeline = pipelines.find((candidate) => candidate.id === current.pipelineId);
        const stage = pipeline?.stages.find((candidate) => candidate.kind === 'ganha');
        if (!pipeline || !stage) continue;
        const after = await this.relocateAsSystem(tx, context, current, pipeline, stage, `Orçamento convertido na venda nº ${sale.number}`);
        updated.set(after.id, after);
      }
    });
    return opportunities.map((opportunity) => updated.get(opportunity.id) ?? opportunity);
  }

  /** Mudança automática (sem checar o dono: quem lê não precisa poder editar). */
  private async relocateAsSystem(tx: Tx, context: CrmContext, current: CrmOpportunity, pipeline: CrmPipeline, stage: CrmStage, reason: string): Promise<CrmOpportunity> {
    // F2-FIX9: autor do histórico e do `updated_by` é o sistema, não quem só abriu a lista.
    const systemContext: CrmContext = { ...context, actorId: SYSTEM, authorize: () => undefined };
    return this.relocate(tx, systemContext, current.id, pipeline, stage, { action: 'crm.opportunity.win', reason });
  }

  /**
   * F2-FIX9: trava o funil (FOR UPDATE, como `deleteStage`/`deletePipeline`) e confere que a etapa
   * ainda existe nele. Sem isso, criar/mover com o funil lido antes da transação gravava numa etapa
   * excluída nesse meio-tempo (a exclusão contou zero oportunidades e apagou).
   */
  private async lockStage(tx: Tx, scope: CrmScope, pipelineId: string, stageId: string): Promise<CrmStage> {
    const pipeline = await this.repository.lockPipeline(tx, scope, pipelineId);
    const stage = pipeline?.stages.find((candidate) => candidate.id === stageId);
    if (!pipeline || !stage) throw new CrmApiError('CRM_STAGE_NOT_FOUND');
    return stage;
  }

  private async lockVisible(tx: Tx, context: CrmContext, id: string, action: CrmRecordAction): Promise<CrmOpportunity> {
    const current = await this.repository.lockOpportunity(tx, context.scope, id);
    if (!current) throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
    context.authorize(current.ownerId, action);
    return current;
  }

  private async linkedQuote(context: CrmContext, quoteId: string): Promise<SalesDocument> {
    const quote = await this.quotes.getDocument(context.scope, quoteId);
    if (!quote) throw new CrmApiError('OPPORTUNITY_QUOTE_UNAVAILABLE');
    try {
      context.sales?.authorize(quote.ownerId, 'view');
    } catch {
      throw new CrmApiError('OPPORTUNITY_QUOTE_UNAVAILABLE');
    }
    return quote;
  }

  private async pipelineOrThrow(scope: CrmScope, id: string): Promise<CrmPipeline> {
    const pipeline = await this.repository.getPipeline(scope, id);
    if (!pipeline) throw new CrmApiError('CRM_PIPELINE_NOT_FOUND');
    return pipeline;
  }

  private async pipelineOfStage(scope: CrmScope, stageId: string): Promise<CrmPipeline> {
    const id = String(stageId).toLowerCase();
    const pipeline = (await this.repository.listPipelines(scope)).find((candidate) => candidate.stages.some((stage) => stage.id === id));
    if (!pipeline) throw new CrmApiError('CRM_STAGE_NOT_FOUND');
    return pipeline;
  }

  private async renumberStages(tx: Tx, scope: CrmScope, stages: readonly CrmStage[], order: readonly string[], actorId: string, skip?: string): Promise<void> {
    for (const [position, id] of order.entries()) {
      if (id === skip) continue;
      const stage = stages.find((candidate) => candidate.id === id);
      if (stage && stage.position !== position) await this.repository.updateStage(tx, scope, id, { position }, actorId);
    }
  }

  private async party(scope: CrmScope, partyId: string, reaches?: PartyReach): Promise<void> {
    const party = isCrmUuid(partyId) ? await this.lookups.parties.get(scope, partyId.toLowerCase()) : null;
    if (!party || party.active === false || reaches?.(party) === false) throw new CrmApiError('OPPORTUNITY_PARTY_NOT_FOUND');
  }

  private async salesperson(scope: CrmScope, id: string) {
    const salesperson = isCrmUuid(id) ? await this.lookups.pricing.getSalesperson(scope, id.toLowerCase()) : null;
    if (!salesperson || !salesperson.active) throw new CrmApiError('OPPORTUNITY_SALESPERSON_NOT_FOUND');
    return salesperson;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

function defaultPipeline(scope: CrmScope): NewCrmPipeline {
  const id = crmIdempotentId(scope, SYSTEM, 'default-pipeline', 'v1');
  return {
    id,
    name: CRM_DEFAULT_PIPELINE_NAME,
    isDefault: true,
    position: 0,
    stages: CRM_DEFAULT_STAGES.map((stage, position) => ({
      id: crmIdempotentId(scope, SYSTEM, 'default-stage', String(position)),
      pipelineId: id,
      name: stage.name,
      position,
      probabilityBp: stage.probabilityBp,
      kind: stage.kind,
    })),
  };
}

function stageDraft(pipelineId: string, input: CrmStageInput, position: number): NewCrmStage {
  if (!(CRM_STAGE_KINDS as readonly string[]).includes(input.kind)) throw new CrmApiError('CRM_INVALID');
  const probabilityBp = input.probabilityBp ?? (input.kind === 'ganha' ? 10000 : 0);
  assertProbability(probabilityBp);
  return { id: randomUUID(), pipelineId, name: requiredText(input.name, CRM_LIMITS.maxNameLength), position, probabilityBp, kind: input.kind };
}

function assertKinds(stages: readonly Pick<CrmStage, 'kind'>[]): void {
  for (const kind of CRM_STAGE_KINDS) if (!stages.some((stage) => stage.kind === kind)) throw new CrmApiError('CRM_STAGE_KIND_REQUIRED');
}

/** Funil e etapa de destino: etapa informada (de qualquer funil ativo), senão a 1ª aberta do funil. */
function placement(pipelines: readonly CrmPipeline[], pipelineId: string | undefined, stageId: string | undefined): { pipeline: CrmPipeline; stage: CrmStage } {
  if (stageId !== undefined) {
    const id = String(stageId).toLowerCase();
    const pipeline = pipelines.find((candidate) => candidate.stages.some((stage) => stage.id === id));
    if (!pipeline || (pipelineId !== undefined && pipeline.id !== String(pipelineId).toLowerCase())) throw new CrmApiError('CRM_STAGE_INVALID');
    return { pipeline, stage: pipeline.stages.find((stage) => stage.id === id)! };
  }
  const pipeline = pipelineId === undefined
    ? pipelines.find((candidate) => candidate.isDefault) ?? pipelines[0]
    : pipelines.find((candidate) => candidate.id === String(pipelineId).toLowerCase());
  const stage = pipeline?.stages.find((candidate) => candidate.kind === 'aberta');
  if (!pipeline || !stage) throw new CrmApiError('CRM_STAGE_INVALID');
  return { pipeline, stage };
}

type Closing = { status: CrmOpportunityStatus; lostReason: string | null; wonAt: string | null; lostAt: string | null };

/** Estado pelo tipo da etapa: ganha marca quando ganhou; perdida exige motivo; aberta reabre. */
function closingFields(kind: CrmStageKind, lostReason: string | undefined, current: CrmOpportunity | undefined, now: Date): Closing {
  const at = now.toISOString();
  if (kind === 'ganha') return { status: 'ganha', lostReason: null, wonAt: current?.status === 'ganha' ? current.wonAt ?? at : at, lostAt: null };
  if (kind === 'perdida') {
    const reason = lostReason?.trim() || (current?.status === 'perdida' ? current.lostReason : undefined);
    if (!reason) throw new CrmApiError('OPPORTUNITY_LOST_REASON_REQUIRED');
    if (reason.length > CRM_LIMITS.maxReasonLength) throw new CrmApiError('CRM_INVALID');
    return { status: 'perdida', lostReason: reason, wonAt: null, lostAt: current?.status === 'perdida' ? current.lostAt ?? at : at };
  }
  return { status: 'aberta', lostReason: null, wonAt: null, lostAt: null };
}

function clampIndex(position: number | undefined, length: number): number {
  if (position === undefined || !Number.isInteger(position)) return length;
  return Math.min(Math.max(position, 0), length);
}

function requiredText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0 || text.length > max) throw new CrmApiError('CRM_INVALID');
  return text;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new CrmApiError('CRM_INVALID');
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}

function assertCents(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > CRM_LIMITS.maxValueCents) throw new CrmApiError('CRM_INVALID');
}

function assertProbability(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 10000) throw new CrmApiError('CRM_INVALID');
}

function assertDate(value: string): void {
  if (!DATE.test(value)) throw new CrmApiError('CRM_INVALID');
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new CrmApiError('CRM_INVALID');
}

function normalize(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase();
}

/** O que vai para a trilha (sem observações longas). */
function snapshot(opportunity: CrmOpportunity): Record<string, unknown> {
  return withoutUndefined({
    title: opportunity.title,
    pipelineId: opportunity.pipelineId,
    stageId: opportunity.stageId,
    status: opportunity.status,
    partyId: opportunity.partyId,
    contactName: opportunity.contactName,
    valueCents: opportunity.valueCents,
    expectedCloseDate: opportunity.expectedCloseDate,
    salespersonId: opportunity.salespersonId,
    ownerId: opportunity.ownerId,
    quoteId: opportunity.quoteId,
    lostReason: opportunity.lostReason,
  });
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
