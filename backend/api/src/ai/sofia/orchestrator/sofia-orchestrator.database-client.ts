import { and, eq, isNull } from 'drizzle-orm';

import {
  channelRouting,
  sofiaConversationLog,
  sofiaHumanQueue,
} from './sofia-orchestrator.schema.js';

import type { DatabaseService, RlsLookupKey } from '../../../database/index.js';
import type {
  ChannelRoutingRow,
  SofiaConversationLogRow,
  SofiaHumanQueueRow,
} from './sofia-orchestrator.schema.js';
import type {
  SofiaChannelProvider,
  SofiaChannelRoute,
  SofiaConversationDirection,
  SofiaConversationLog,
  SofiaConversationLogInput,
  SofiaHumanQueueInput,
  SofiaHumanQueueItem,
  SofiaManagedRouteInput,
  SofiaOrchestratorRepository,
} from './sofia-orchestrator.types.js';

type ExecuteRows<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): ExecuteRows<TRow>;
};

type SelectBuilder = {
  from(table: unknown): SelectFromBuilder<Record<string, unknown>>;
};

type ReturningExecutor<TRow> = {
  returning(): ExecuteRows<TRow>;
};

type InsertBuilder<TRow> = {
  values(value: Record<string, unknown>): {
    onConflictDoUpdate(value: {
      target: unknown;
      targetWhere?: unknown;
      set: Record<string, unknown>;
    }): ReturningExecutor<TRow>;
    returning(): ExecuteRows<TRow>;
  };
};

type SofiaOrchestratorDrizzleClient = {
  select(): SelectBuilder;
  insert(table: unknown): InsertBuilder<Record<string, unknown>>;
};

export class DrizzleSofiaOrchestratorRepository implements SofiaOrchestratorRepository {
  constructor(private readonly database: DatabaseService) {}

  async resolveRoute(provider: SofiaChannelProvider, channelKey: string): Promise<SofiaChannelRoute | undefined> {
    // Webhook de entrada: ainda sem inquilino; a política mostra só a rota desta chave.
    const rows = await this.run({ keys: { 'dz23.channel_route_provider': provider, 'dz23.channel_route_key': channelKey } }, (client) => client.select()
      .from(channelRouting)
      .where(and(
        eq(channelRouting.provider, provider),
        eq(channelRouting.channelKey, channelKey),
        eq(channelRouting.status, 'active'),
        isNull(channelRouting.deletedAt),
      ))
      .execute()) as ChannelRoutingRow[];

    return rows[0] ? routeFromRow(rows[0]) : undefined;
  }

  async resolveRouteForScope(provider: SofiaChannelProvider, channelKey: string, tenantId: string, companyId: string): Promise<SofiaChannelRoute | undefined> {
    const rows = await this.run({ tenantId, companyId }, (client) => client.select().from(channelRouting).where(and(
      eq(channelRouting.provider, provider),
      eq(channelRouting.channelKey, channelKey),
      eq(channelRouting.tenantId, tenantId),
      eq(channelRouting.companyId, companyId),
      eq(channelRouting.status, 'active'),
      isNull(channelRouting.deletedAt),
    )).execute()) as ChannelRoutingRow[];
    return rows[0] ? routeFromRow(rows[0]) : undefined;
  }

  async saveManagedRoute(input: SofiaManagedRouteInput): Promise<SofiaChannelRoute> {
    const now = new Date();
    const rows = await this.run({ tenantId: input.tenantId, companyId: input.companyId }, (client) => client
      .insert(channelRouting)
      .values({
        ...input,
        autoReplyEnabled: true,
        updatedAt: now,
        deletedAt: input.status === 'archived' ? now : null,
      })
      .onConflictDoUpdate({
        target: [channelRouting.provider, channelRouting.channelKey],
        targetWhere: isNull(channelRouting.deletedAt),
        set: {
          displayName: input.displayName,
          tenantId: input.tenantId,
          companyId: input.companyId,
          project: input.project,
          qdrantCollection: input.qdrantCollection,
          autoReplyEnabled: true,
          status: input.status,
          updatedAt: now,
          deletedAt: input.status === 'archived' ? now : null,
        },
      })
      .returning()
      .execute()) as ChannelRoutingRow[];
    return routeFromRow(requiredRow(rows));
  }

  async hasConversationLog(messageId: string, direction: SofiaConversationDirection | undefined, tenantId: string): Promise<boolean> {
    // A política mostra a linha pela chave da transação, sem olhar o inquilino; o filtro por
    // inquilino fica aqui (F0-C4b item 9): o log de outro inquilino não conta como "já registrado".
    const rows = await this.run({ keys: { 'dz23.sofia_message_id': messageId } }, (client) => client.select()
      .from(sofiaConversationLog)
      .where(and(
        eq(sofiaConversationLog.messageId, messageId),
        eq(sofiaConversationLog.tenantId, tenantId),
        ...(direction ? [eq(sofiaConversationLog.direction, direction)] : []),
        isNull(sofiaConversationLog.deletedAt),
      ))
      .execute()) as SofiaConversationLogRow[];

    return rows.length > 0;
  }

  async logConversation(input: SofiaConversationLogInput): Promise<SofiaConversationLog> {
    return this.run({ tenantId: input.tenantId, companyId: input.companyId, keys: { 'dz23.sofia_message_id': input.messageId } }, async (client) => {
    const existing = await client.select()
      .from(sofiaConversationLog)
      .where(and(
        eq(sofiaConversationLog.messageId, input.messageId),
        eq(sofiaConversationLog.direction, input.direction),
        isNull(sofiaConversationLog.deletedAt),
      ))
      .execute() as SofiaConversationLogRow[];

    if (existing[0]) {
      assertSameMessageScope(existing[0], input);
      return logFromRow(existing[0]);
    }

    const rows = await client
      .insert(sofiaConversationLog)
      .values({
        tenantId: input.tenantId,
        companyId: input.companyId ?? null,
        project: input.project,
        contactWaId: input.contactWaId,
        direction: input.direction,
        messageId: input.messageId,
        messageType: input.messageType ?? 'text',
        intent: input.intent ?? null,
        confidence: typeof input.confidence === 'number' ? input.confidence.toString() : null,
        provider: input.provider ?? null,
        status: input.status ?? 'recorded',
        latencyMs: input.latencyMs ?? null,
        rawEventHash: input.rawEventHash ?? null,
        llmProvider: input.llmProvider ?? null,
        llmModel: input.llmModel ?? null,
        inputTokens: input.inputTokens ?? null,
        outputTokens: input.outputTokens ?? null,
        totalTokens: input.totalTokens ?? null,
        reportedCostUsdMicros: input.reportedCostUsdMicros ?? null,
      })
      .returning()
      .execute() as SofiaConversationLogRow[];

    return logFromRow(requiredRow(rows));
    });
  }

  async enqueueHuman(input: SofiaHumanQueueInput): Promise<SofiaHumanQueueItem> {
    return this.run({ tenantId: input.tenantId, companyId: input.companyId, keys: { 'dz23.sofia_message_id': input.messageId } }, async (client) => {
    const existing = await client.select()
      .from(sofiaHumanQueue)
      .where(and(
        eq(sofiaHumanQueue.messageId, input.messageId),
        isNull(sofiaHumanQueue.deletedAt),
      ))
      .execute() as SofiaHumanQueueRow[];

    if (existing[0]) {
      assertSameMessageScope(existing[0], input);
      return queueFromRow(existing[0]);
    }

    const rows = await client
      .insert(sofiaHumanQueue)
      .values({
        tenantId: input.tenantId,
        companyId: input.companyId ?? null,
        project: input.project,
        contactWaId: input.contactWaId,
        contactName: input.contactName ?? null,
        messageId: input.messageId,
        messageText: input.messageText ?? null,
        reason: input.reason,
        intent: input.intent ?? null,
        confidence: typeof input.confidence === 'number' ? input.confidence.toString() : null,
        status: input.status ?? 'pending',
      })
      .returning()
      .execute() as SofiaHumanQueueRow[];

    return queueFromRow(requiredRow(rows));
    });
  }

  async health() {
    return {
      status: 'connected' as const,
      repository: 'drizzle' as const,
      databaseStatus: 'connected' as const,
      cacheTtlSeconds: 60,
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private run<T>(
    context: { tenantId?: string | undefined; companyId?: string | null | undefined; keys?: Partial<Record<RlsLookupKey, string>> },
    handler: (client: SofiaOrchestratorDrizzleClient) => Promise<T>,
  ): Promise<T> {
    return this.database.withRlsContext(context, (transaction) => handler(transaction as unknown as SofiaOrchestratorDrizzleClient));
  }
}

export class SofiaOrchestratorUnavailableError extends Error {
  constructor() {
    super('SOFIA_ORCHESTRATOR_UNAVAILABLE');
    this.name = 'SofiaOrchestratorUnavailableError';
  }
}

export class UnavailableSofiaOrchestratorRepository implements SofiaOrchestratorRepository {
  async resolveRoute(): Promise<never> {
    throw new SofiaOrchestratorUnavailableError();
  }

  async resolveRouteForScope(): Promise<never> {
    throw new SofiaOrchestratorUnavailableError();
  }

  async saveManagedRoute(): Promise<never> {
    throw new SofiaOrchestratorUnavailableError();
  }

  async hasConversationLog(): Promise<never> {
    throw new SofiaOrchestratorUnavailableError();
  }

  async logConversation(): Promise<never> {
    throw new SofiaOrchestratorUnavailableError();
  }

  async enqueueHuman(): Promise<never> {
    throw new SofiaOrchestratorUnavailableError();
  }

  async health() {
    return {
      status: 'unavailable' as const,
      repository: 'unavailable' as const,
      databaseStatus: 'disconnected' as const,
      cacheTtlSeconds: 60,
      checkedAt: new Date().toISOString(),
      error: 'SOFIA_ORCHESTRATOR_UNAVAILABLE' as const,
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

// F0-C4b item 4: a linha achada por message_id só volta se for do mesmo inquilino e empresa;
// senão é colisão de id entre escopos (ou tentativa de ler o log alheio) e falha fechado.
// F0-B7 (auditoria DeepSeek da C4b): responde 409 com código próprio em vez de 500 genérico;
// a mensagem é neutra (sem conteúdo da conversa nem o escopo alheio), inclusive no log.
export class SofiaMessageScopeMismatchError extends Error {
  readonly code = 'SOFIA_MESSAGE_SCOPE_MISMATCH';
  readonly statusCode = 409;

  constructor() {
    super('Message id already used in another scope.');
    this.name = 'SofiaMessageScopeMismatchError';
  }
}

function assertSameMessageScope(
  row: { tenantId: string; companyId: string | null },
  input: { tenantId: string; companyId?: string | undefined },
): void {
  if (row.tenantId !== input.tenantId || (row.companyId ?? null) !== (input.companyId ?? null)) {
    throw new SofiaMessageScopeMismatchError();
  }
}

function requiredRow<TRow>(rows: TRow[]): TRow {
  if (!rows[0]) {
    throw new Error('SOFIA_ORCHESTRATOR_WRITE_FAILED');
  }

  return rows[0];
}

function routeFromRow(row: ChannelRoutingRow): SofiaChannelRoute {
  return {
    id: row.id,
    provider: row.provider as SofiaChannelProvider,
    channelKey: row.channelKey,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    tenantId: row.tenantId,
    ...(row.companyId ? { companyId: row.companyId } : {}),
    project: row.project,
    qdrantCollection: row.qdrantCollection,
    autoReplyEnabled: row.autoReplyEnabled,
    ...(row.businessHours ? { businessHours: row.businessHours as Record<string, unknown> } : {}),
    status: row.status as SofiaChannelRoute['status'],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function logFromRow(row: SofiaConversationLogRow): SofiaConversationLog {
  return {
    id: row.id,
    tenantId: row.tenantId,
    ...(row.companyId ? { companyId: row.companyId } : {}),
    project: row.project,
    contactWaId: row.contactWaId,
    direction: row.direction as SofiaConversationDirection,
    messageId: row.messageId,
    messageType: row.messageType,
    ...(row.intent ? { intent: row.intent } : {}),
    ...(row.confidence === null ? {} : { confidence: Number(row.confidence) }),
    ...(row.provider ? { provider: row.provider } : {}),
    status: row.status,
    ...(typeof row.latencyMs === 'number' ? { latencyMs: row.latencyMs } : {}),
    ...(row.rawEventHash ? { rawEventHash: row.rawEventHash } : {}),
    ...(row.llmProvider ? { llmProvider: row.llmProvider } : {}),
    ...(row.llmModel ? { llmModel: row.llmModel } : {}),
    ...(typeof row.inputTokens === 'number' ? { inputTokens: row.inputTokens } : {}),
    ...(typeof row.outputTokens === 'number' ? { outputTokens: row.outputTokens } : {}),
    ...(typeof row.totalTokens === 'number' ? { totalTokens: row.totalTokens } : {}),
    ...(typeof row.reportedCostUsdMicros === 'number' ? { reportedCostUsdMicros: row.reportedCostUsdMicros } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function queueFromRow(row: SofiaHumanQueueRow): SofiaHumanQueueItem {
  return {
    id: row.id,
    tenantId: row.tenantId,
    ...(row.companyId ? { companyId: row.companyId } : {}),
    project: row.project,
    contactWaId: row.contactWaId,
    ...(row.contactName ? { contactName: row.contactName } : {}),
    messageId: row.messageId,
    ...(row.messageText ? { messageText: row.messageText } : {}),
    reason: row.reason as SofiaHumanQueueItem['reason'],
    ...(row.intent ? { intent: row.intent } : {}),
    ...(row.confidence === null ? {} : { confidence: Number(row.confidence) }),
    status: row.status as SofiaHumanQueueItem['status'],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}
