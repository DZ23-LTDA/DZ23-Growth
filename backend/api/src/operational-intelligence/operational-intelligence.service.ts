import { and, desc, eq, inArray, isNull, lt, notInArray } from 'drizzle-orm';

import { agentToolOperations } from '../agent-executions/agent-execution.schema.js';
import { sofiaConversationLog } from '../ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { crmOpportunities, crmStageHistory } from '../crm/crm.schema.js';
import { documentAuditEvents, documentShares, documentUploadSessions, tenantDocuments } from '../documents/document.schema.js';
import { salesContracts } from '../recurring-contracts/contracts.schema.js';
import { salesDocumentEvents, salesDocuments } from '../sales/sales.schema.js';
import { workspaceRecords } from '../workspace-records/workspace-records.schema.js';
import { workspaceActivityEvents } from './operational-intelligence.schema.js';

import { decideAccess } from '../access-control/access-policy.js';
import { workspaceAccessTarget } from '../access-control/require-access.js';
import { F2_MOVED_WORKSPACE_RESOURCES, isMovedWorkspaceResource } from '../workspace-records/moved-resources.js';
import { workspaceRecordResources } from '../workspace-records/workspace-records.types.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';

export type OperationalScope = { tenantId: string; companyId: string };
export type TimelineEvent = {
  id: string;
  source: 'workspace' | 'sofia';
  resource: string;
  recordId: string;
  action: string;
  title: string;
  status?: string;
  actorId?: string;
  /**
   * F2-H6: dono do registro de origem (o mesmo que decide "só os seus"): `ownerId` do registro de
   * workspace, do documento de venda ou da oportunidade; o dono do documento; quem pediu a ação da
   * Sofia. Ausente quando a origem não tem dono (conversa) ou não existe mais.
   */
  ownerId?: string;
  /** F2-H6: direção do título quando o evento é do financeiro (lida do registro, não do retrato). */
  direction?: 'receber' | 'pagar';
  occurredAt: string;
};
export type NextBestAction = {
  id: string;
  /** F2-I2: `contract` (contrato recorrente em rascunho) substitui `signature`; `inventory` volta com a F5. */
  kind: 'approval' | 'task' | 'collection' | 'follow_up' | 'contract' | 'signature' | 'inventory';
  priority: 'critical' | 'high' | 'medium';
  title: string;
  explanation: string;
  count: number;
  href: string;
  requiresApproval: boolean;
};

/**
 * F1-FIX14: o que o perfil vê, item a item. A linha do tempo e as próximas ações juntam registros de
 * vários recursos; não há 403 geral, cada evento (ou registro contado) passa por aqui.
 */
export type OperationalVisibility = {
  /** Registro de workspace (ou o retrato dele no evento): recurso + dados (direção, dono…). */
  record(resource: string, data: Record<string, unknown>): boolean;
  /** Vê algum documento (decide se a consulta de eventos de documento roda). */
  documents: boolean;
  /**
   * F1-FIX17 item 3 + F1-FIX18 item 4: evento de documento cujo DONO (quem criou o documento) é
   * `ownerId` ("só os seus": só os dos próprios documentos). Dono desconhecido: "só os seus" não vê.
   */
  documentEvent(ownerId: string | undefined): boolean;
  /**
   * F1-FIX17 item 3: o registro de conversa da Sofia não tem dono (nem responsável); só quem vê
   * TODAS as conversas vê o evento. "Só as suas" não vê nenhum (falha fechada).
   */
  conversations: boolean;
  /** Vê alguma ação da Sofia (decide se elas entram). */
  sofiaActions: boolean;
  /** F1-FIX17 item 3: ação da Sofia pedida por `requestedBy` ("só as suas": só as próprias). */
  sofiaAction(requestedBy: string): boolean;
  /** F2-H6: vê algum documento de venda ou oportunidade (decide se as consultas de vendas e do funil rodam). */
  sales: boolean;
  /**
   * F2-H6: evento de venda ou de oportunidade cujo dono é `ownerId` (recurso `sales`, como as telas
   * de vendas e do funil). Dono desconhecido: "só os seus" não vê.
   */
  salesRecord(ownerId: string | undefined): boolean;
  /** F2-I2: vê algum contrato recorrente (decide se a consulta de contratos roda). */
  contracts: boolean;
  /** F2-I2: contrato recorrente cujo dono é `ownerId` (recurso `contracts`, "só os seus"). */
  contractRecord(ownerId: string | undefined): boolean;
  /** Nada visível: nem consulta o banco. */
  nothing: boolean;
};

const RECORD_RESOURCES: ReadonlySet<string> = new Set(workspaceRecordResources);

/** Visibilidade pelo mesmo decideAccess das telas. Recurso fora do mapa de acesso: invisível. */
export function operationalVisibilityFor(actorId: string, access: EffectiveAccess): OperationalVisibility {
  const can = (resource: Parameters<typeof decideAccess>[2]['resource']) => decideAccess(actorId, access, { resource, action: 'view' }).allowed;
  const record = (resource: string, data: Record<string, unknown>): boolean => {
    if (!RECORD_RESOURCES.has(resource)) return false;
    // O retrato do evento (gatilho record_workspace_activity) não guarda a direção do lançamento:
    // sem ela, só quem vê as DUAS direções vê o evento (senão "a receber" veria título "a pagar").
    if (resource === 'finance' && typeof data.direction !== 'string') return can('finance_receivables') && can('finance_payables');
    try {
      return decideAccess(actorId, access, workspaceAccessTarget(resource as WorkspaceRecordResource, data as WorkspaceRecordData, 'view')).allowed;
    } catch {
      return false;
    }
  };
  const ownedBy = (resource: 'documents' | 'sofia' | 'sales' | 'contracts') => (ownerId: string | undefined): boolean =>
    decideAccess(actorId, access, { resource, action: 'view', record: ownerId ? { ownerId } : {} }).allowed;
  const seesAll = (resource: 'inbox'): boolean => access?.isOwner === true || (can(resource) && Array.isArray(access?.grants)
    && access.grants.some((grant) => grant.resource === resource && grant.actions.includes('view') && grant.ownOnly !== true));
  const anyView = access?.isOwner === true || (Array.isArray(access?.grants) && access.grants.some((grant) => grant.actions.includes('view')));
  return {
    record,
    documents: can('documents'),
    documentEvent: ownedBy('documents'),
    conversations: seesAll('inbox'),
    sofiaActions: can('sofia'),
    sofiaAction: ownedBy('sofia'),
    sales: can('sales'),
    salesRecord: ownedBy('sales'),
    contracts: can('contracts'),
    contractRecord: ownedBy('contracts'),
    nothing: !anyView,
  };
}

type QueryExecutor<TRow> = { execute(): Promise<TRow[]> };
type QueryLimit<TRow> = { limit(value: number): QueryExecutor<TRow> };
type QueryOrder<TRow> = { orderBy(value: unknown): QueryLimit<TRow> };
type QueryWhere<TRow> = { where(value: unknown): QueryOrder<TRow> };
type SelectClient = { select(): { from(table: unknown): QueryWhere<Record<string, unknown>> } };

export class OperationalIntelligenceService {
  constructor(private readonly database: DatabaseService) {}

  async timeline(scope: OperationalScope, limit: number, filter: { resource?: string; recordId?: string }, visibility: OperationalVisibility): Promise<TimelineEvent[]> {
    if (visibility.nothing) return [];
    return this.database.withTenantScope(scope, async (transaction) => {
    const client = this.client(transaction);
    const recordIdIsUuid = !filter.recordId || isUuid(filter.recordId);
    const activityConditions = [
      eq(workspaceActivityEvents.tenantId, scope.tenantId),
      eq(workspaceActivityEvents.companyId, scope.companyId),
      // F2-I2: clientes, produtos, negócios, contratos e o PDV antigo viraram domínio próprio; o
      // histórico desses registros antigos não entra (nem o registro de origem é lido).
      notInArray(workspaceActivityEvents.resource, [...F2_MOVED_WORKSPACE_RESOURCES]),
      ...(filter.resource ? [eq(workspaceActivityEvents.resource, filter.resource)] : []),
      ...(filter.recordId ? [eq(workspaceActivityEvents.recordId, filter.recordId)] : []),
    ];
    const includeActivity = recordIdIsUuid && !(filter.resource && isMovedWorkspaceResource(filter.resource));
    const includeDocuments = visibility.documents && (!filter.resource || filter.resource === 'documents') && recordIdIsUuid;
    // F1-FIX17 item 3: o evento de conversa é identificado pelo id da conversa (nunca o telefone);
    // filtro que não é UUID (um telefone, por exemplo) não consulta conversas: não vira oráculo.
    const includeConversations = visibility.conversations && (!filter.resource || filter.resource === 'conversations') && recordIdIsUuid;
    // F2-H6: domínio de vendas (C4) e funil (C7): mudança de estado do documento e de etapa da oportunidade.
    const includeSales = visibility.sales && (!filter.resource || filter.resource === 'sales') && recordIdIsUuid;
    const includeOpportunities = visibility.sales && (!filter.resource || filter.resource === 'opportunities') && recordIdIsUuid;
    const [activityRows, operations, documentEvents, conversationEvents, salesEvents, opportunityEvents] = await Promise.all([
      includeActivity ? client.select().from(workspaceActivityEvents).where(and(...activityConditions)).orderBy(desc(workspaceActivityEvents.occurredAt)).limit(limit).execute() : [],
      client.select().from(agentToolOperations).where(and(
        eq(agentToolOperations.tenantId, scope.tenantId),
        eq(agentToolOperations.companyId, scope.companyId),
      )).orderBy(desc(agentToolOperations.createdAt)).limit(limit).execute(),
      includeDocuments ? client.select().from(documentAuditEvents).where(and(
        eq(documentAuditEvents.tenantId, scope.tenantId), eq(documentAuditEvents.companyId, scope.companyId),
        ...(filter.recordId ? [eq(documentAuditEvents.targetId, filter.recordId)] : []),
      )).orderBy(desc(documentAuditEvents.occurredAt)).limit(limit).execute() : [],
      includeConversations ? client.select().from(sofiaConversationLog).where(and(
        eq(sofiaConversationLog.tenantId, scope.tenantId), eq(sofiaConversationLog.companyId, scope.companyId),
        isNull(sofiaConversationLog.deletedAt),
        ...(filter.recordId ? [eq(sofiaConversationLog.id, filter.recordId)] : []),
      )).orderBy(desc(sofiaConversationLog.createdAt)).limit(limit).execute() : [],
      includeSales ? client.select().from(salesDocumentEvents).where(and(
        eq(salesDocumentEvents.tenantId, scope.tenantId), eq(salesDocumentEvents.companyId, scope.companyId),
        ...(filter.recordId ? [eq(salesDocumentEvents.documentId, filter.recordId)] : []),
      )).orderBy(desc(salesDocumentEvents.createdAt)).limit(limit).execute() : [],
      includeOpportunities ? client.select().from(crmStageHistory).where(and(
        eq(crmStageHistory.tenantId, scope.tenantId), eq(crmStageHistory.companyId, scope.companyId),
        ...(filter.recordId ? [eq(crmStageHistory.opportunityId, filter.recordId)] : []),
      )).orderBy(desc(crmStageHistory.createdAt)).limit(limit).execute() : [],
    ]);
    // F2-I2: defesa em profundidade (a consulta já exclui): nada dos recursos antigos passa daqui.
    const activity = activityRows.filter((row) => !isMovedWorkspaceResource(String(row.resource ?? '')));
    // F1-FIX18 item 4: o evento de documento decide pelo dono do documento, não por quem agiu.
    // F2-H6: idem para o registro de workspace (dono e direção), a venda e a oportunidade: o retrato
    // do evento não guarda dono nem direção; quem decide é o registro de origem.
    const [documentOwners, sourceRecords, saleDocuments, opportunities] = await Promise.all([
      this.documentOwners(client, scope, documentEvents),
      this.workspaceSources(client, scope, activity),
      this.salesDocumentsOf(client, scope, salesEvents),
      this.opportunitiesOf(client, scope, opportunityEvents),
    ]);

    const workspaceEvents = activity.map((row) => {
      const resource = String(row.resource ?? '');
      // Registro de origem que sumiu (apagado de vez): fica o retrato, sem dono nem direção (falha fechada).
      const accessData = sourceRecords.get(`${resource}:${String(row.recordId)}`) ?? object(row.snapshot);
      return { row, resource, accessData };
    }).filter(({ resource, accessData }) => visibility.record(resource, accessData))
      .map(({ row, accessData }) => toWorkspaceEvent(row, accessData));

    return [
      ...workspaceEvents,
      ...(filter.resource || filter.recordId || !visibility.sofiaActions ? [] : operations.filter((row) => visibility.sofiaAction(String(row.requestedBy ?? ''))).map(toSofiaEvent)),
      ...documentEvents.flatMap((row) => {
        const ownerId = documentOwners.get(documentTargetKey(row));
        return visibility.documentEvent(ownerId) ? [toDocumentEvent(row, ownerId)] : [];
      }),
      ...conversationEvents.map(toConversationEvent),
      // Venda ou oportunidade que não existe mais (ou apagada): o evento não aparece para ninguém.
      ...salesEvents.flatMap((row) => {
        const document = saleDocuments.get(String(row.documentId));
        return document && visibility.salesRecord(document.ownerId) ? [toSalesEvent(row, document)] : [];
      }),
      ...opportunityEvents.flatMap((row) => {
        const opportunity = opportunities.get(String(row.opportunityId));
        return opportunity && visibility.salesRecord(opportunity.ownerId) ? [toOpportunityEvent(row, opportunity)] : [];
      }),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, limit);
    });
  }

  async recommendations(scope: OperationalScope, visibility: OperationalVisibility): Promise<NextBestAction[]> {
    if (visibility.nothing) return [];
    return this.database.withTenantScope(scope, async (transaction) => {
    const client = this.client(transaction);
    const now = Date.now();
    const staleBefore = new Date(now - STALE_OPPORTUNITY_MS);
    const [records, operations, opportunities, contracts] = await Promise.all([
      // F2-I2: dos registros de workspace só tarefas e financeiro entram nas próximas ações.
      client.select().from(workspaceRecords).where(and(
        eq(workspaceRecords.tenantId, scope.tenantId),
        eq(workspaceRecords.companyId, scope.companyId),
        inArray(workspaceRecords.resource, [...RECOMMENDATION_RECORD_RESOURCES]),
      )).orderBy(desc(workspaceRecords.updatedAt)).limit(5_000).execute(),
      client.select().from(agentToolOperations).where(and(
        eq(agentToolOperations.tenantId, scope.tenantId),
        eq(agentToolOperations.companyId, scope.companyId),
      )).orderBy(desc(agentToolOperations.createdAt)).limit(1_000).execute(),
      // F2-I2: funil (C7) — oportunidades abertas sem atualização há 3 dias, fora da demonstração.
      visibility.sales ? client.select().from(crmOpportunities).where(and(
        eq(crmOpportunities.tenantId, scope.tenantId),
        eq(crmOpportunities.companyId, scope.companyId),
        eq(crmOpportunities.status, 'aberta'),
        eq(crmOpportunities.isDemo, false),
        isNull(crmOpportunities.deletedAt),
        lt(crmOpportunities.updatedAt, staleBefore),
      )).orderBy(desc(crmOpportunities.updatedAt)).limit(5_000).execute() : [],
      // F2-I2: contratos recorrentes (D1) em rascunho, aguardando ativação.
      visibility.contracts ? client.select().from(salesContracts).where(and(
        eq(salesContracts.tenantId, scope.tenantId),
        eq(salesContracts.companyId, scope.companyId),
        eq(salesContracts.status, 'rascunho'),
        isNull(salesContracts.deletedAt),
      )).orderBy(desc(salesContracts.updatedAt)).limit(5_000).execute() : [],
    ]);
    // F1-FIX14: só conta o que o perfil vê (registro a registro: dono, direção do financeiro…).
    const activeRecords = records.filter((record) => !record.deletedAt && RECOMMENDATION_RECORD_RESOURCES.includes(String(record.resource ?? '') as typeof RECOMMENDATION_RECORD_RESOURCES[number])
      && visibility.record(String(record.resource ?? ''), object(record.data)));
    const recommendations: NextBestAction[] = [];
    const pendingApprovals = visibility.sofiaActions
      ? operations.filter((operation) => operation.status === 'pending_approval' && visibility.sofiaAction(String(operation.requestedBy ?? ''))).length
      : 0;
    if (pendingApprovals) recommendations.push(action('approval', 'critical', `${pendingApprovals} ações da Sofia aguardam decisão`, 'Revise impacto, custo e risco antes da execução.', pendingApprovals, '/dashboard/aprovacoes', true));

    const overdueTasks = activeRecords.filter((record) => record.resource === 'tasks' && isOpen(record.data) && isPast(record.data, ['dueDate', 'deadline'], now)).length;
    if (overdueTasks) recommendations.push(action('task', 'high', `${overdueTasks} tarefas estão atrasadas`, 'Priorize responsáveis e prazos para evitar perda de atendimento.', overdueTasks, '/dashboard/tarefas', false));

    const overdueFinance = activeRecords.filter((record) => record.resource === 'finance' && ['overdue', 'vencido', 'atrasado'].includes(text(record.data, 'status'))).length;
    if (overdueFinance) recommendations.push(action('collection', 'high', `${overdueFinance} cobranças precisam de ação`, 'Inicie a régua de cobrança usando somente canais e consentimentos válidos.', overdueFinance, '/dashboard/financeiro', true));

    // F2-I2: o Postgres já filtra; o serviço confere de novo (estado, demonstração, apagado, prazo) e o dono.
    const staleOpportunities = opportunities.filter((row) => row.status === 'aberta' && row.isDemo !== true && !row.deletedAt
      && now - asDate(row.updatedAt).getTime() > STALE_OPPORTUNITY_MS && visibility.salesRecord(ownerOf(row))).length;
    if (staleOpportunities) recommendations.push(action('follow_up', 'high', `${staleOpportunities} oportunidades estão sem avanço`, 'Faça o próximo contato com contexto antes que as oportunidades esfriem.', staleOpportunities, '/dashboard/funil', false));

    const draftContracts = contracts.filter((row) => row.status === 'rascunho' && !row.deletedAt && visibility.contractRecord(ownerOf(row))).length;
    if (draftContracts) recommendations.push(action('contract', 'medium', `${draftContracts} contratos em rascunho aguardam ativação`, 'Revise itens, cobrança e reajuste e ative o contrato para gerar as cobranças.', draftContracts, '/dashboard/vendas?aba=contratos', true));
    // Estoque mínimo: o catálogo (B2) não guarda saldo; a recomendação volta com o estoque da F5.
    return recommendations;
    });
  }

  /**
   * F1-FIX18 item 4: dono de cada alvo de evento de documento (chave `tipo:id`). Documento → quem o
   * criou; compartilhamento → o dono do documento compartilhado; envio → quem abriu o envio. Alvo
   * que não existe mais fica sem dono (e "só os seus" não vê o evento).
   */
  private async documentOwners(client: SelectClient, scope: OperationalScope, events: Array<Record<string, unknown>>): Promise<Map<string, string>> {
    const owners = new Map<string, string>();
    if (events.length === 0) return owners;
    const targets = (type: string) => [...new Set(events.filter((row) => String(row.targetType ?? 'document') === type).map((row) => String(row.targetId)))];
    const inScope = (table: typeof tenantDocuments | typeof documentShares | typeof documentUploadSessions, idList: string[]) => and(
      eq(table.tenantId, scope.tenantId), eq(table.companyId, scope.companyId), inArray(table.id, idList),
    );
    const shareIds = targets('share');
    const uploadIds = targets('upload');
    const [shares, uploads] = await Promise.all([
      shareIds.length ? client.select().from(documentShares).where(inScope(documentShares, shareIds)).orderBy(desc(documentShares.id)).limit(shareIds.length).execute() : [],
      uploadIds.length ? client.select().from(documentUploadSessions).where(inScope(documentUploadSessions, uploadIds)).orderBy(desc(documentUploadSessions.id)).limit(uploadIds.length).execute() : [],
    ]);
    const shareDocuments = new Map(shares.filter((row) => shareIds.includes(String(row.id))).map((row) => [String(row.id), String(row.documentId)]));
    const documentIds = [...new Set([...targets('document'), ...shareDocuments.values()])];
    const documents = documentIds.length
      ? await client.select().from(tenantDocuments).where(inScope(tenantDocuments, documentIds)).orderBy(desc(tenantDocuments.id)).limit(documentIds.length).execute()
      : [];
    const documentOwner = new Map(documents
      .filter((row) => documentIds.includes(String(row.id)) && typeof row.createdBy === 'string' && row.createdBy !== '')
      .map((row) => [String(row.id), String(row.createdBy)]));
    for (const [id, owner] of documentOwner) owners.set(`document:${id}`, owner);
    for (const [shareId, documentId] of shareDocuments) {
      const owner = documentOwner.get(documentId);
      if (owner) owners.set(`share:${shareId}`, owner);
    }
    for (const row of uploads) {
      if (uploadIds.includes(String(row.id)) && typeof row.createdBy === 'string' && row.createdBy !== '') owners.set(`upload:${String(row.id)}`, row.createdBy);
    }
    return owners;
  }

  /**
   * F2-H6: dados atuais do registro de workspace de cada evento (chave `recurso:id`), para decidir
   * pelo dono, pela direção e pelo escopo do título como as telas fazem. O registro apagado logicamente
   * continua valendo (o dono não muda); o que não existe mais não entra no mapa.
   */
  private async workspaceSources(client: SelectClient, scope: OperationalScope, events: Array<Record<string, unknown>>): Promise<Map<string, Record<string, unknown>>> {
    const sources = new Map<string, Record<string, unknown>>();
    const ids = [...new Set(events.map((row) => String(row.recordId)).filter(isUuid))];
    if (ids.length === 0) return sources;
    const rows = await client.select().from(workspaceRecords).where(and(
      eq(workspaceRecords.tenantId, scope.tenantId), eq(workspaceRecords.companyId, scope.companyId), inArray(workspaceRecords.id, ids),
    )).orderBy(desc(workspaceRecords.id)).limit(ids.length).execute();
    for (const row of rows) {
      if (ids.includes(String(row.id))) sources.set(`${String(row.resource)}:${String(row.id)}`, object(row.data));
    }
    return sources;
  }

  /** F2-H6: dono, tipo e número de cada documento de venda dos eventos (apagado fica de fora). */
  private async salesDocumentsOf(client: SelectClient, scope: OperationalScope, events: Array<Record<string, unknown>>): Promise<Map<string, SalesSource>> {
    const documents = new Map<string, SalesSource>();
    const ids = [...new Set(events.map((row) => String(row.documentId)).filter(isUuid))];
    if (ids.length === 0) return documents;
    const rows = await client.select().from(salesDocuments).where(and(
      eq(salesDocuments.tenantId, scope.tenantId), eq(salesDocuments.companyId, scope.companyId),
      inArray(salesDocuments.id, ids), isNull(salesDocuments.deletedAt),
    )).orderBy(desc(salesDocuments.id)).limit(ids.length).execute();
    for (const row of rows) {
      if (!ids.includes(String(row.id)) || row.deletedAt || typeof row.ownerId !== 'string' || row.ownerId === '') continue;
      documents.set(String(row.id), { ownerId: row.ownerId, kind: String(row.kind), number: String(row.number) });
    }
    return documents;
  }

  /** F2-H6: dono e título de cada oportunidade dos eventos do funil (apagada fica de fora). */
  private async opportunitiesOf(client: SelectClient, scope: OperationalScope, events: Array<Record<string, unknown>>): Promise<Map<string, OpportunitySource>> {
    const opportunities = new Map<string, OpportunitySource>();
    const ids = [...new Set(events.map((row) => String(row.opportunityId)).filter(isUuid))];
    if (ids.length === 0) return opportunities;
    const rows = await client.select().from(crmOpportunities).where(and(
      eq(crmOpportunities.tenantId, scope.tenantId), eq(crmOpportunities.companyId, scope.companyId),
      inArray(crmOpportunities.id, ids), isNull(crmOpportunities.deletedAt),
    )).orderBy(desc(crmOpportunities.id)).limit(ids.length).execute();
    for (const row of rows) {
      if (!ids.includes(String(row.id)) || row.deletedAt || typeof row.ownerId !== 'string' || row.ownerId === '') continue;
      opportunities.set(String(row.id), { ownerId: row.ownerId, title: firstText(row, ['title']) ?? 'Oportunidade' });
    }
    return opportunities;
  }

  private client(transaction: DatabaseTransaction): SelectClient {
    return transaction as unknown as SelectClient;
  }
}

type SalesSource = { ownerId: string; kind: string; number: string };

/** F2-I2: registros de workspace que ainda alimentam as próximas ações. */
const RECOMMENDATION_RECORD_RESOURCES = ['tasks', 'finance'] as const;
const STALE_OPPORTUNITY_MS = 3 * 86_400_000;

function ownerOf(row: Record<string, unknown>): string | undefined {
  return typeof row.ownerId === 'string' && row.ownerId !== '' ? row.ownerId : undefined;
}
type OpportunitySource = { ownerId: string; title: string };

/** Mesma regra de `accessResourceFor`: "pagar"/"out" é a pagar; qualquer outra direção é a receber. */
const PAYABLE_DIRECTIONS: ReadonlySet<string> = new Set(['pagar', 'out']);

function financeDirection(data: Record<string, unknown>): 'receber' | 'pagar' | undefined {
  if (typeof data.direction !== 'string') return undefined;
  return PAYABLE_DIRECTIONS.has(data.direction.trim().toLocaleLowerCase('pt-BR')) ? 'pagar' : 'receber';
}

function toWorkspaceEvent(row: Record<string, unknown>, accessData: Record<string, unknown>): TimelineEvent {
  const snapshot = object(row.snapshot);
  const resource = String(row.resource ?? 'workspace');
  const status = firstText(snapshot, ['status']);
  const ownerId = firstText(accessData, ['ownerId']);
  const direction = resource === 'finance' ? financeDirection(accessData) : undefined;
  return {
    id: String(row.id), source: 'workspace', resource, recordId: String(row.recordId), action: String(row.action),
    title: firstText(snapshot, ['name', 'title', 'number', 'contactName']) ?? resource,
    ...(status ? { status } : {}),
    ...(row.actorId ? { actorId: String(row.actorId) } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(direction ? { direction } : {}),
    occurredAt: asDate(row.occurredAt).toISOString(),
  };
}

function toSofiaEvent(row: Record<string, unknown>): TimelineEvent {
  return {
    id: `sofia:${String(row.id)}`, source: 'sofia', resource: 'sofia-actions', recordId: String(row.id),
    action: String(row.status), title: `Sofia · ${String(row.toolName)}`,
    status: String(row.status), actorId: String(row.requestedBy), ownerId: String(row.requestedBy), occurredAt: asDate(row.createdAt).toISOString(),
  };
}

const SALES_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({ orcamento: 'Orçamento', pedido: 'Pedido', venda: 'Venda' });

function toSalesEvent(row: Record<string, unknown>, document: SalesSource): TimelineEvent {
  return {
    id: `sales:${String(row.id)}`, source: 'workspace', resource: 'sales', recordId: String(row.documentId),
    action: row.fromStatus ? 'sales.status_changed' : 'sales.created',
    title: `${SALES_KIND_LABELS[document.kind] ?? 'Documento de venda'} nº ${document.number}`,
    status: String(row.toStatus),
    ...(typeof row.createdBy === 'string' && row.createdBy ? { actorId: row.createdBy } : {}),
    ownerId: document.ownerId, occurredAt: asDate(row.createdAt).toISOString(),
  };
}

function toOpportunityEvent(row: Record<string, unknown>, opportunity: OpportunitySource): TimelineEvent {
  return {
    id: `opportunity:${String(row.id)}`, source: 'workspace', resource: 'opportunities', recordId: String(row.opportunityId),
    action: row.fromStageId || row.fromStatus ? 'opportunity.stage_changed' : 'opportunity.created',
    title: opportunity.title, status: String(row.toStatus),
    ...(typeof row.createdBy === 'string' && row.createdBy ? { actorId: row.createdBy } : {}),
    ownerId: opportunity.ownerId, occurredAt: asDate(row.createdAt).toISOString(),
  };
}

function documentTargetKey(row: Record<string, unknown>): string {
  return `${String(row.targetType ?? 'document')}:${String(row.targetId)}`;
}

function toDocumentEvent(row: Record<string, unknown>, ownerId: string | undefined): TimelineEvent {
  const action = String(row.action);
  const targetType = String(row.targetType ?? 'document');
  return {
    id: `document:${String(row.id)}`, source: 'workspace', resource: 'documents', recordId: String(row.targetId),
    action, title: documentTitle(action, targetType), actorId: String(row.actorId),
    ...(ownerId ? { ownerId } : {}), occurredAt: asDate(row.occurredAt).toISOString(),
  };
}

function toConversationEvent(row: Record<string, unknown>): TimelineEvent {
  const direction = String(row.direction ?? 'inbound');
  const messageType = String(row.messageType ?? 'text');
  const provider = String(row.provider ?? 'whatsapp');
  const status = String(row.status ?? 'recorded');
  return {
    // F1-FIX17 item 3: o id da conversa, nunca o número do contato (`contactWaId`).
    id: `conversation:${String(row.id)}`, source: 'sofia', resource: 'conversations', recordId: String(row.id),
    action: direction === 'outbound' ? 'message.sent' : 'message.received',
    title: conversationTitle(direction, messageType, provider), status, occurredAt: asDate(row.createdAt).toISOString(),
  };
}

function documentTitle(action: string, targetType: string): string {
  const labels: Record<string, string> = {
    'document.upload_reserved': 'Envio de documento reservado', 'document.upload_url_issued': 'Envio de documento liberado',
    'document.created': 'Documento criado', 'document.share_created': 'Compartilhamento criado',
    'document.share_revoked': 'Compartilhamento revogado', 'document.share_accessed': 'Documento compartilhado acessado',
  };
  return labels[action] ?? `Documento · ${targetType}`;
}

function conversationTitle(direction: string, messageType: string, provider: string): string {
  const typeLabels: Record<string, string> = { text: 'texto', audio: 'áudio', image: 'imagem', document: 'documento', video: 'vídeo', location: 'localização' };
  const channelLabels: Record<string, string> = { meta_whatsapp: 'WhatsApp oficial', evolution: 'WhatsApp por QR Code', whatsapp: 'WhatsApp' };
  const action = direction === 'outbound' ? 'enviado' : 'recebido';
  return `${channelLabels[provider] ?? provider} · ${typeLabels[messageType] ?? messageType} ${action}`;
}

function action(kind: NextBestAction['kind'], priority: NextBestAction['priority'], title: string, explanation: string, count: number, href: string, requiresApproval: boolean): NextBestAction {
  return { id: `${kind}:${count}`, kind, priority, title, explanation, count, href, requiresApproval };
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function firstText(value: Record<string, unknown>, keys: string[]): string | undefined { for (const key of keys) { const result = value[key]; if (typeof result === 'string' && result.trim()) return result.trim(); } return undefined; }
function text(value: unknown, key: string): string { return String(object(value)[key] ?? '').trim().toLowerCase(); }
function isOpen(value: unknown): boolean { return !['done', 'completed', 'closed', 'cancelled', 'concluido', 'concluída', 'ganho', 'perdido'].includes(text(value, 'status')); }
function isPast(value: unknown, keys: string[], now: number): boolean { const raw = firstText(object(value), keys); return raw ? Number.isFinite(Date.parse(raw)) && Date.parse(raw) < now : false; }
function asDate(value: unknown): Date { const parsed = value instanceof Date ? value : new Date(String(value ?? 0)); return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed; }
function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value); }
