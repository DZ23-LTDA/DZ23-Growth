import { and, desc, eq, inArray, isNull } from 'drizzle-orm';

import { agentToolOperations } from '../agent-executions/agent-execution.schema.js';
import { sofiaConversationLog } from '../ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { documentAuditEvents, documentShares, documentUploadSessions, tenantDocuments } from '../documents/document.schema.js';
import { workspaceRecords } from '../workspace-records/workspace-records.schema.js';
import { workspaceActivityEvents } from './operational-intelligence.schema.js';

import { decideAccess } from '../access-control/access-policy.js';
import { workspaceAccessTarget } from '../access-control/require-access.js';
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
  occurredAt: string;
};
export type NextBestAction = {
  id: string;
  kind: 'approval' | 'task' | 'collection' | 'follow_up' | 'signature' | 'inventory';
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
  const ownedBy = (resource: 'documents' | 'sofia') => (ownerId: string | undefined): boolean =>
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
      ...(filter.resource ? [eq(workspaceActivityEvents.resource, filter.resource)] : []),
      ...(filter.recordId ? [eq(workspaceActivityEvents.recordId, filter.recordId)] : []),
    ];
    const includeActivity = recordIdIsUuid;
    const includeDocuments = visibility.documents && (!filter.resource || filter.resource === 'documents') && recordIdIsUuid;
    // F1-FIX17 item 3: o evento de conversa é identificado pelo id da conversa (nunca o telefone);
    // filtro que não é UUID (um telefone, por exemplo) não consulta conversas: não vira oráculo.
    const includeConversations = visibility.conversations && (!filter.resource || filter.resource === 'conversations') && recordIdIsUuid;
    const [activity, operations, documentEvents, conversationEvents] = await Promise.all([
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
    ]);
    // F1-FIX18 item 4: o evento de documento decide pelo dono do documento, não por quem agiu.
    const documentOwners = await this.documentOwners(client, scope, documentEvents);

    return [
      ...activity.filter((row) => visibility.record(String(row.resource ?? ''), object(row.snapshot))).map(toWorkspaceEvent),
      ...(filter.resource || filter.recordId || !visibility.sofiaActions ? [] : operations.filter((row) => visibility.sofiaAction(String(row.requestedBy ?? ''))).map(toSofiaEvent)),
      ...documentEvents.filter((row) => visibility.documentEvent(documentOwners.get(documentTargetKey(row)))).map(toDocumentEvent),
      ...conversationEvents.map(toConversationEvent),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, limit);
    });
  }

  async recommendations(scope: OperationalScope, visibility: OperationalVisibility): Promise<NextBestAction[]> {
    if (visibility.nothing) return [];
    return this.database.withTenantScope(scope, async (transaction) => {
    const client = this.client(transaction);
    const [records, operations] = await Promise.all([
      client.select().from(workspaceRecords).where(and(
        eq(workspaceRecords.tenantId, scope.tenantId),
        eq(workspaceRecords.companyId, scope.companyId),
      )).orderBy(desc(workspaceRecords.updatedAt)).limit(5_000).execute(),
      client.select().from(agentToolOperations).where(and(
        eq(agentToolOperations.tenantId, scope.tenantId),
        eq(agentToolOperations.companyId, scope.companyId),
      )).orderBy(desc(agentToolOperations.createdAt)).limit(1_000).execute(),
    ]);
    // F1-FIX14: só conta o que o perfil vê (registro a registro: dono, direção do financeiro…).
    const activeRecords = records.filter((record) => !record.deletedAt && visibility.record(String(record.resource ?? ''), object(record.data)));
    const now = Date.now();
    const recommendations: NextBestAction[] = [];
    const pendingApprovals = visibility.sofiaActions
      ? operations.filter((operation) => operation.status === 'pending_approval' && visibility.sofiaAction(String(operation.requestedBy ?? ''))).length
      : 0;
    if (pendingApprovals) recommendations.push(action('approval', 'critical', `${pendingApprovals} ações da Sofia aguardam decisão`, 'Revise impacto, custo e risco antes da execução.', pendingApprovals, '/dashboard/aprovacoes', true));

    const overdueTasks = activeRecords.filter((record) => record.resource === 'tasks' && isOpen(record.data) && isPast(record.data, ['dueDate', 'deadline'], now)).length;
    if (overdueTasks) recommendations.push(action('task', 'high', `${overdueTasks} tarefas estão atrasadas`, 'Priorize responsáveis e prazos para evitar perda de atendimento.', overdueTasks, '/dashboard/tarefas', false));

    const overdueFinance = activeRecords.filter((record) => record.resource === 'finance' && ['overdue', 'vencido', 'atrasado'].includes(text(record.data, 'status'))).length;
    if (overdueFinance) recommendations.push(action('collection', 'high', `${overdueFinance} cobranças precisam de ação`, 'Inicie a régua de cobrança usando somente canais e consentimentos válidos.', overdueFinance, '/dashboard/financeiro', true));

    const staleDeals = activeRecords.filter((record) => record.resource === 'deals' && isOpen(record.data) && now - asDate(record.updatedAt).getTime() > 3 * 86_400_000).length;
    if (staleDeals) recommendations.push(action('follow_up', 'high', `${staleDeals} negócios estão sem avanço`, 'Faça o próximo contato com contexto antes que as oportunidades esfriem.', staleDeals, '/dashboard/vendas', false));

    const unsignedContracts = activeRecords.filter((record) => record.resource === 'contracts' && ['pending', 'sent', 'aguardando_assinatura'].includes(text(record.data, 'status'))).length;
    if (unsignedContracts) recommendations.push(action('signature', 'medium', `${unsignedContracts} contratos aguardam assinatura`, 'Envie lembretes aos signatários pendentes e acompanhe a conclusão.', unsignedContracts, '/dashboard/contratos', true));

    const lowStock = activeRecords.filter((record) => record.resource === 'products' && number(record.data, ['stock', 'quantity']) <= number(record.data, ['minStock', 'minimumStock']) && number(record.data, ['minStock', 'minimumStock']) > 0).length;
    if (lowStock) recommendations.push(action('inventory', 'medium', `${lowStock} produtos atingiram o estoque mínimo`, 'Planeje reposição para evitar ruptura de venda.', lowStock, '/dashboard/estoque', false));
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

  private client(transaction: DatabaseTransaction): SelectClient {
    return transaction as unknown as SelectClient;
  }
}

function toWorkspaceEvent(row: Record<string, unknown>): TimelineEvent {
  const snapshot = object(row.snapshot);
  const resource = String(row.resource ?? 'workspace');
  const status = firstText(snapshot, ['status']);
  return {
    id: String(row.id), source: 'workspace', resource, recordId: String(row.recordId), action: String(row.action),
    title: firstText(snapshot, ['name', 'title', 'number', 'contactName']) ?? resource,
    ...(status ? { status } : {}),
    ...(row.actorId ? { actorId: String(row.actorId) } : {}), occurredAt: asDate(row.occurredAt).toISOString(),
  };
}

function toSofiaEvent(row: Record<string, unknown>): TimelineEvent {
  return {
    id: `sofia:${String(row.id)}`, source: 'sofia', resource: 'sofia-actions', recordId: String(row.id),
    action: String(row.status), title: `Sofia · ${String(row.toolName)}`,
    status: String(row.status), actorId: String(row.requestedBy), occurredAt: asDate(row.createdAt).toISOString(),
  };
}

function documentTargetKey(row: Record<string, unknown>): string {
  return `${String(row.targetType ?? 'document')}:${String(row.targetId)}`;
}

function toDocumentEvent(row: Record<string, unknown>): TimelineEvent {
  const action = String(row.action);
  const targetType = String(row.targetType ?? 'document');
  return {
    id: `document:${String(row.id)}`, source: 'workspace', resource: 'documents', recordId: String(row.targetId),
    action, title: documentTitle(action, targetType), actorId: String(row.actorId), occurredAt: asDate(row.occurredAt).toISOString(),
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
function number(value: unknown, keys: string[]): number { for (const key of keys) { const candidate = Number(object(value)[key]); if (Number.isFinite(candidate)) return candidate; } return 0; }
function asDate(value: unknown): Date { const parsed = value instanceof Date ? value : new Date(String(value ?? 0)); return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed; }
function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value); }
