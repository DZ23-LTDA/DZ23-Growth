import { randomUUID } from 'node:crypto';

import type {
  SofiaChannelProvider,
  SofiaChannelRoute,
  SofiaConversationDirection,
  SofiaConversationLog,
  SofiaConversationLogInput,
  SofiaHumanQueueInput,
  SofiaHumanQueueItem,
  SofiaManagedRouteInput,
  SofiaOrchestratorHealth,
  SofiaOrchestratorRepository,
} from './sofia-orchestrator.types.js';

export type InMemorySofiaOrchestratorData = {
  routes?: SofiaChannelRoute[];
  conversationLogs?: SofiaConversationLog[];
  humanQueue?: SofiaHumanQueueItem[];
};

export class InMemorySofiaOrchestratorRepository implements SofiaOrchestratorRepository {
  readonly routes: SofiaChannelRoute[];
  readonly conversationLogs: SofiaConversationLog[];
  readonly humanQueue: SofiaHumanQueueItem[];

  constructor(data: InMemorySofiaOrchestratorData = {}) {
    this.routes = [...(data.routes ?? [])];
    this.conversationLogs = [...(data.conversationLogs ?? [])];
    this.humanQueue = [...(data.humanQueue ?? [])];
  }

  async resolveRoute(provider: SofiaChannelProvider, channelKey: string): Promise<SofiaChannelRoute | undefined> {
    return this.routes.find((route) => (
      route.provider === provider
      && route.channelKey === channelKey
      && route.status === 'active'
      && !route.deletedAt
    ));
  }

  async resolveRouteForScope(provider: SofiaChannelProvider, channelKey: string, tenantId: string, companyId: string): Promise<SofiaChannelRoute | undefined> {
    return this.routes.find((route) => route.provider === provider && route.channelKey === channelKey && route.tenantId === tenantId && route.companyId === companyId && route.status === 'active' && !route.deletedAt);
  }

  async saveManagedRoute(input: SofiaManagedRouteInput): Promise<SofiaChannelRoute> {
    const existing = this.routes.find(
      (route) => route.provider === input.provider && route.channelKey === input.channelKey,
    );
    const now = new Date().toISOString();
    const route: SofiaChannelRoute = {
      id: existing?.id ?? randomUUID(),
      ...input,
      autoReplyEnabled: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(input.status === 'archived' ? { deletedAt: now } : {}),
    };
    if (existing) {
      this.routes.splice(this.routes.indexOf(existing), 1, route);
    } else {
      this.routes.push(route);
    }
    return route;
  }

  async hasConversationLog(messageId: string, direction?: SofiaConversationDirection): Promise<boolean> {
    return this.conversationLogs.some((log) => (
      log.messageId === messageId
      && !log.deletedAt
      && (!direction || log.direction === direction)
    ));
  }

  async logConversation(input: SofiaConversationLogInput): Promise<SofiaConversationLog> {
    const existing = this.conversationLogs.find((log) => (
      log.messageId === input.messageId
      && log.direction === input.direction
      && !log.deletedAt
    ));

    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    const log: SofiaConversationLog = {
      id: randomUUID(),
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      project: input.project,
      contactWaId: input.contactWaId,
      direction: input.direction,
      messageId: input.messageId,
      messageType: input.messageType ?? 'text',
      ...(input.intent ? { intent: input.intent } : {}),
      ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      status: input.status ?? 'recorded',
      ...(typeof input.latencyMs === 'number' ? { latencyMs: input.latencyMs } : {}),
      ...(input.rawEventHash ? { rawEventHash: input.rawEventHash } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.conversationLogs.push(log);

    return log;
  }

  async enqueueHuman(input: SofiaHumanQueueInput): Promise<SofiaHumanQueueItem> {
    const existing = this.humanQueue.find((item) => item.messageId === input.messageId && !item.deletedAt);

    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    const item: SofiaHumanQueueItem = {
      id: randomUUID(),
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      project: input.project,
      contactWaId: input.contactWaId,
      ...(input.contactName ? { contactName: input.contactName } : {}),
      messageId: input.messageId,
      ...(input.messageText ? { messageText: input.messageText } : {}),
      reason: input.reason,
      ...(input.intent ? { intent: input.intent } : {}),
      ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
      status: input.status ?? 'pending',
      createdAt: now,
      updatedAt: now,
    };
    this.humanQueue.push(item);

    return item;
  }

  async health(): Promise<SofiaOrchestratorHealth> {
    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      cacheTtlSeconds: 60,
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
