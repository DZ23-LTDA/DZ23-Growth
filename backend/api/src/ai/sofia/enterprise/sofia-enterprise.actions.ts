import type { SofiaChannelRoute } from '../orchestrator/index.js';
import type { SofiaContextItem } from '../memory/sofia-memory.types.js';
import type { SofiaEnterpriseIntent } from './sofia-enterprise.types.js';
import type { WorkspaceRecordsRepository } from '../../../workspace-records/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../../../workspace-records/index.js';
import type { AiMemoryModule } from '../../memory/index.js';

const maxWorkspaceRecords = 3;
const redactedKeyPattern = /(token|secret|password|senha|hash|authorization|cookie|api[_-]?key|private[_-]?key)/iu;

type SofiaActionsLogger = {
  info?(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
};

const resourcesByIntent: Readonly<Record<SofiaEnterpriseIntent, WorkspaceRecordResource[]>> = {
  sales: ['products', 'deals', 'contacts'],
  support: ['tasks', 'contacts', 'knowledge'],
  billing: ['finance', 'contracts'],
  scheduling: ['calendar', 'contacts'],
  contract: ['contracts', 'documents'],
  finance: ['finance', 'reports'],
  document: ['documents', 'contracts'],
  operations: ['modules', 'automations', 'whatsapp', 'agents', 'companies', 'users', 'inventory'],
  human_handoff: ['contacts', 'tasks'],
  unknown: ['contacts', 'products', 'knowledge'],
};

const memoryModuleByResource: Partial<Record<WorkspaceRecordResource, AiMemoryModule>> = {
  contacts: 'customers',
  products: 'products',
  deals: 'customers',
  finance: 'financial',
  calendar: 'appointments',
  contracts: 'contracts',
  documents: 'documents',
  tasks: 'support',
  knowledge: 'support',
  reports: 'support',
  modules: 'support',
  automations: 'support',
  whatsapp: 'support',
  agents: 'support',
  companies: 'customers',
  users: 'customers',
  inventory: 'products',
};

export type SofiaEnterpriseActionContextInput = {
  route: SofiaChannelRoute;
  intent: SofiaEnterpriseIntent;
  query: string;
};

export type SofiaEnterpriseHandoffTaskInput = {
  route: SofiaChannelRoute;
  messageId: string;
  contactWaId: string;
  contactName?: string;
  intent: SofiaEnterpriseIntent;
  reason: string;
  messageText?: string;
};

export type SofiaEnterpriseSalesFollowUpInput = {
  route: SofiaChannelRoute;
  messageId: string;
  contactWaId: string;
  contactName?: string;
  messageText: string;
  replyText: string;
};

export type SofiaEnterpriseInboxSyncInput = {
  route: SofiaChannelRoute;
  messageId: string;
  contactWaId: string;
  contactName?: string;
  direction: 'in' | 'out';
  body: string;
  messageType?: string;
  media?: {
    url?: string;
    mimeType?: string;
    filename?: string;
    caption?: string;
    voice?: boolean;
  };
};

export class SofiaEnterpriseActionsService {
  constructor(
    private readonly workspaceRecords?: WorkspaceRecordsRepository,
    private readonly logger?: SofiaActionsLogger,
  ) {}

  async collectContext(input: SofiaEnterpriseActionContextInput): Promise<SofiaContextItem[]> {
    if (!this.workspaceRecords || !input.route.companyId) {
      return [];
    }

    const query = input.query.trim();
    const resources = resourcesByIntent[input.intent] ?? resourcesByIntent.unknown;
    const items: SofiaContextItem[] = [];

    for (const resource of resources) {
      try {
        const result = await this.workspaceRecords.list({
          tenantId: input.route.tenantId,
          companyId: input.route.companyId,
          resource,
          ...(query ? { q: query } : {}),
          page: 1,
          pageSize: maxWorkspaceRecords,
        });

        for (const record of result.items.slice(0, maxWorkspaceRecords)) {
          items.push(toContextItem(input.route, resource, record));
        }
      } catch {
        continue;
      }
    }

    return items.slice(0, 6);
  }

  async createHumanHandoffTask(input: SofiaEnterpriseHandoffTaskInput): Promise<WorkspaceRecordData | undefined> {
    if (!this.workspaceRecords || !input.route.companyId) {
      return undefined;
    }

    try {
      return await this.workspaceRecords.create({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'tasks',
        actorId: 'sofia-enterprise',
        data: {
          type: 'sofia_human_handoff',
          title: `Atendimento Sofia - ${input.contactName ?? input.contactWaId}`,
          status: 'open',
          priority: priorityForReason(input.reason),
          source: 'sofia',
          provider: input.route.provider,
          channelKey: input.route.channelKey,
          contactWaId: input.contactWaId,
          ...(input.contactName ? { contactName: input.contactName } : {}),
          messageId: input.messageId,
          intent: input.intent,
          reason: input.reason,
          ...(input.messageText ? { summary: redactText(input.messageText).slice(0, 500) } : {}),
          createdByAgent: 'sofia',
        },
      });
    } catch {
      return undefined;
    }
  }

  async createSalesFollowUpTask(input: SofiaEnterpriseSalesFollowUpInput): Promise<WorkspaceRecordData | undefined> {
    if (!this.workspaceRecords || !input.route.companyId) {
      return undefined;
    }

    try {
      const existing = await this.workspaceRecords.list({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'tasks',
        q: input.messageId,
        page: 1,
        pageSize: 1,
      });
      if (existing.items.some((item) => item.sofiaMessageId === input.messageId && item.type === 'sofia_sales_follow_up')) {
        return existing.items[0];
      }

      return await this.workspaceRecords.create({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'tasks',
        actorId: 'sofia-enterprise',
        data: {
          type: 'sofia_sales_follow_up',
          title: `Follow-up comercial Sofia - ${input.contactName ?? input.contactWaId}`,
          status: 'open',
          priority: 'normal',
          source: 'sofia',
          provider: input.route.provider,
          channelKey: input.route.channelKey,
          contactWaId: input.contactWaId,
          ...(input.contactName ? { contactName: input.contactName } : {}),
          sofiaMessageId: input.messageId,
          intent: 'sales',
          nextAction: 'review_and_follow_up',
          customerSummary: redactText(input.messageText).slice(0, 500),
          sofiaSummary: redactText(input.replyText).slice(0, 500),
          createdByAgent: 'sofia',
        },
      });
    } catch {
      return undefined;
    }
  }

  async syncInboxThread(input: SofiaEnterpriseInboxSyncInput): Promise<WorkspaceRecordData | undefined> {
    if (!this.workspaceRecords || !input.route.companyId) {
      this.logger?.warn({
        event: 'sofia_inbox_sync_skipped',
        reasonCode: !this.workspaceRecords ? 'WORKSPACE_RECORDS_UNAVAILABLE' : 'SOFIA_ROUTE_COMPANY_REQUIRED',
        provider: input.route.provider,
        channelKey: maskOperationalId(input.route.channelKey),
        tenantId: maskOperationalId(input.route.tenantId),
        companyId: maskOperationalId(input.route.companyId),
        contactWaId: maskOperationalId(input.contactWaId),
        messageId: maskOperationalId(input.messageId),
        direction: input.direction,
      }, 'Sofia could not sync the WhatsApp inbox thread.');
      return undefined;
    }

    const canonicalContactWaId = canonicalWhatsAppId(input.contactWaId);
    const message = toInboxMessage(input);
    const now = new Date().toISOString();

    try {
      const existing = await this.workspaceRecords.list({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'whatsapp',
        q: canonicalContactWaId,
        page: 1,
        pageSize: 20,
      });
      const thread = existing.items.find((item) => item.recordType === 'inbox_thread'
        && Array.isArray(item.tags)
        && item.tags.some((tag) => typeof tag === 'string'
          && tag.startsWith('wa:')
          && canonicalWhatsAppId(tag.slice(3)) === canonicalContactWaId));

      if (thread?.id && typeof thread.id === 'string') {
        const currentMessages = Array.isArray(thread.messages) ? thread.messages as WorkspaceRecordData[] : [];
        const currentTags = Array.isArray(thread.tags)
          ? thread.tags.filter((tag): tag is string => typeof tag === 'string')
          : [];
        if (currentMessages.some((item) => item.id === input.messageId)) {
          this.logInboxSync(input, 'deduped', thread.id);
          return thread;
        }

        const updated = await this.workspaceRecords.update({
          tenantId: input.route.tenantId,
          companyId: input.route.companyId,
          resource: 'whatsapp',
          id: thread.id,
          actorId: 'sofia-enterprise',
          data: {
            messages: [...currentMessages, message],
            unread: input.direction === 'in' ? true : Boolean(thread.unread),
            status: thread.status === 'Resolvida' ? 'Aberta' : thread.status,
            assignee: input.direction === 'out' ? 'Sofia' : thread.assignee,
            updatedAt: now,
            contactWaId: canonicalContactWaId,
            tags: [`wa:${canonicalContactWaId}`, ...currentTags.filter((tag) => !tag.startsWith('wa:'))],
          },
        });
        this.logInboxSync(input, 'updated', thread.id);
        return updated;
      }

      const created = await this.workspaceRecords.create({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'whatsapp',
        actorId: 'sofia-enterprise',
        data: {
          recordType: 'inbox_thread',
          customer: input.contactName ?? canonicalContactWaId,
          channel: 'WhatsApp',
          priority: 'Média',
          status: input.direction === 'out' ? 'Em atendimento' : 'Aberta',
          assignee: input.direction === 'out' ? 'Sofia' : null,
          tags: [
            `wa:${canonicalContactWaId}`,
            `provider:${input.route.provider}`,
            `channel:${input.route.channelKey}`,
            'sofia',
          ],
          unread: input.direction === 'in',
          slaDueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          createdAt: now,
          updatedAt: now,
          messages: [message],
          notes: [],
          provider: input.route.provider,
          channelKey: input.route.channelKey,
          project: input.route.project,
          contactWaId: canonicalContactWaId,
          ...(input.contactName ? { contactName: input.contactName } : {}),
        },
      });
      this.logInboxSync(input, 'created', typeof created.id === 'string' ? created.id : undefined);
      return created;
    } catch (error) {
      this.logger?.warn({
        event: 'sofia_inbox_sync_failed',
        provider: input.route.provider,
        channelKey: maskOperationalId(input.route.channelKey),
        tenantId: maskOperationalId(input.route.tenantId),
        companyId: maskOperationalId(input.route.companyId),
        contactWaId: maskOperationalId(input.contactWaId),
        messageId: maskOperationalId(input.messageId),
        direction: input.direction,
        errorCode: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
      }, 'Sofia could not sync the WhatsApp inbox thread.');
      return undefined;
    }
  }

  private logInboxSync(input: SofiaEnterpriseInboxSyncInput, outcome: 'created' | 'updated' | 'deduped', threadId?: string): void {
    this.logger?.info?.({
      event: 'sofia_inbox_sync_completed',
      outcome,
      provider: input.route.provider,
      channelKey: maskOperationalId(input.route.channelKey),
      tenantId: maskOperationalId(input.route.tenantId),
      companyId: maskOperationalId(input.route.companyId),
      contactWaId: maskOperationalId(input.contactWaId),
      messageId: maskOperationalId(input.messageId),
      ...(threadId ? { threadId: maskOperationalId(threadId) } : {}),
      direction: input.direction,
    }, 'Sofia synced the WhatsApp inbox thread.');
  }
}

function canonicalWhatsAppId(value: string): string {
  const trimmed = value.trim();
  const [user, domain] = trimmed.split('@', 2);
  if (domain && domain.toLowerCase() !== 's.whatsapp.net') return trimmed.toLowerCase();
  const digits = user?.replace(/\D/gu, '');
  return digits && digits.length >= 8 ? digits : trimmed.toLowerCase();
}

function maskOperationalId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}

function toInboxMessage(input: SofiaEnterpriseInboxSyncInput): WorkspaceRecordData {
  return {
    id: input.messageId,
    author: input.direction === 'in' ? 'customer' : 'agent',
    body: redactText(input.body || `[${input.messageType ?? 'message'}]`).slice(0, 4000),
    at: new Date().toISOString(),
    source: 'sofia',
    direction: input.direction,
    messageType: input.messageType ?? 'text',
    ...(input.media && Object.values(input.media).some((value) => value !== undefined)
      ? { media: input.media }
      : {}),
  };
}

function toContextItem(route: SofiaChannelRoute, resource: WorkspaceRecordResource, record: WorkspaceRecordData): SofiaContextItem {
  const id = typeof record.id === 'string' ? record.id : 'unknown';

  return {
    content: `Workspace ${resource}: ${summarizeRecord(record)}`,
    score: 0.74,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: memoryModuleByResource[resource] ?? 'support',
      scope: 'company',
      memoryDocumentId: `workspace:${resource}:${id}`,
    },
    metadata: {
      origin: 'workspace-records',
      resource,
    },
  };
}

function summarizeRecord(record: WorkspaceRecordData): string {
  return JSON.stringify(redactRecord(record)).slice(0, 700);
}

function redactRecord(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactRecord);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
    key,
    redactedKeyPattern.test(key) ? '[redacted]' : redactRecord(entry),
  ]));
}

function priorityForReason(reason: string): 'normal' | 'high' {
  return reason === 'sensitive_intent' || reason === 'requested_human' ? 'high' : 'normal';
}

function redactText(value: string): string {
  return value
    .replace(/(token|secret|password|senha|hash|authorization|cookie|api[_-]?key)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]');
}
