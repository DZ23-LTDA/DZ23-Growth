import { and, desc, eq, isNull } from 'drizzle-orm';

import { agentToolOperations } from '../agent-executions/agent-execution.schema.js';
import { sofiaConversationLog } from '../ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { documentAuditEvents } from '../documents/document.schema.js';
import { workspaceRecords } from '../workspace-records/workspace-records.schema.js';
import { workspaceActivityEvents } from './operational-intelligence.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';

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

type QueryExecutor<TRow> = { execute(): Promise<TRow[]> };
type QueryLimit<TRow> = { limit(value: number): QueryExecutor<TRow> };
type QueryOrder<TRow> = { orderBy(value: unknown): QueryLimit<TRow> };
type QueryWhere<TRow> = { where(value: unknown): QueryOrder<TRow> };
type SelectClient = { select(): { from(table: unknown): QueryWhere<Record<string, unknown>> } };

export class OperationalIntelligenceService {
  constructor(private readonly database: DatabaseService) {}

  async timeline(scope: OperationalScope, limit = 100, filter: { resource?: string; recordId?: string } = {}): Promise<TimelineEvent[]> {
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
    const includeDocuments = (!filter.resource || filter.resource === 'documents') && recordIdIsUuid;
    const includeConversations = !filter.resource || filter.resource === 'conversations';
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
        ...(filter.recordId ? [eq(sofiaConversationLog.contactWaId, filter.recordId)] : []),
      )).orderBy(desc(sofiaConversationLog.createdAt)).limit(limit).execute() : [],
    ]);

    return [
      ...activity.map(toWorkspaceEvent),
      ...(filter.resource || filter.recordId ? [] : operations.map(toSofiaEvent)),
      ...documentEvents.map(toDocumentEvent),
      ...conversationEvents.map(toConversationEvent),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, limit);
    });
  }

  async recommendations(scope: OperationalScope): Promise<NextBestAction[]> {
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
    const activeRecords = records.filter((record) => !record.deletedAt);
    const now = Date.now();
    const recommendations: NextBestAction[] = [];
    const pendingApprovals = operations.filter((operation) => operation.status === 'pending_approval').length;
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
    id: `conversation:${String(row.id)}`, source: 'sofia', resource: 'conversations', recordId: String(row.contactWaId),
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
