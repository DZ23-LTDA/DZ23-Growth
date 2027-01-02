import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import type { DatabaseService } from '../database/index.js';
import type { ConversationQuery, InboxConversationPatch, InboxRepository } from './inbox.repository.js';
import {
  inboxAuditEvents,
  inboxBusinessHours,
  inboxConversations,
  inboxHolidays,
  inboxLabels,
  inboxMacros,
  inboxMessages,
  inboxQueues,
  inboxTeamMembers,
  inboxTeams,
} from './inbox.schema.js';
import { InboxError } from './inbox.types.js';
import type {
  InboxAuditEvent,
  InboxBusinessHour,
  InboxConversation,
  InboxHoliday,
  InboxLabel,
  InboxMacro,
  InboxMessage,
  InboxQueue,
  InboxScope,
  InboxTeam,
  InboxTeamMember,
} from './inbox.types.js';

/** Violação de UNIQUE (23505) de `constraint`, no erro do driver ou na causa (Drizzle). */
function isUniqueViolation(error: unknown, constraint: string): boolean {
  for (let current: unknown = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (record.code === '23505' && record.constraint === constraint) return true;
    current = record.cause;
  }
  return false;
}

function queueNameTakenError(): InboxError {
  return new InboxError('INBOX_QUEUE_NAME_TAKEN', 'A queue with this name already exists.', 409);
}

export class DrizzleInboxRepository implements InboxRepository {
  constructor(private readonly database: DatabaseService) {}
  businessTimeZone(scope: InboxScope): Promise<string> {
    return this.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, (tx) => readCompanyTimeZone(tx, scope));
  }
  async listConversations(scope: InboxScope, query: ConversationQuery = {}) {
    return this.database.withTenantScope(scope, async (tx) => {
      const conversations = tx
        .select()
        .from(inboxConversations)
        .where(and(
          scopeWhere(scope, inboxConversations),
          query.assigneeActorId === undefined ? undefined : eq(inboxConversations.assigneeActorId, query.assigneeActorId),
        ))
        .orderBy(desc(inboxConversations.updatedAt), desc(inboxConversations.id));
      return (await (query.window ? conversations.limit(query.window.limit).offset(query.window.offset) : conversations)).map(conversation);
    });
  }
  async findConversation(scope: InboxScope, id: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .select()
        .from(inboxConversations)
        .where(and(scopeWhere(scope, inboxConversations), eq(inboxConversations.id, id)));
      return rows[0] ? conversation(rows[0]) : undefined;
    });
  }
  async listAttachmentAssignees(scope: InboxScope, mediaAssetId: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .selectDistinct({ id: inboxConversations.id, assignee: inboxConversations.assigneeActorId })
        .from(inboxMessages)
        .innerJoin(inboxConversations, and(
          eq(inboxConversations.tenantId, inboxMessages.tenantId),
          eq(inboxConversations.companyId, inboxMessages.companyId),
          eq(inboxConversations.id, inboxMessages.conversationId),
        ))
        .where(and(scopeWhere(scope, inboxMessages), eq(inboxMessages.mediaAssetId, mediaAssetId)));
      return rows.map((row) => row.assignee);
    });
  }
  async createConversation(value: InboxConversation, audit: InboxAuditEvent) {
    return this.database.withTenantScope(value, async (tx) => {
      const rows = await tx
        .insert(inboxConversations)
        .values(conversationInsert(value))
        .returning();
      await tx.insert(inboxAuditEvents).values(auditInsert(audit));
      if (!rows[0]) throw new Error('INBOX_WRITE_FAILED');
      return conversation(rows[0]);
    });
  }
  async compareAndSwapConversation(input: {
    scope: InboxScope;
    id: string;
    expectedVersion: number;
    patch: InboxConversationPatch;
    audit: InboxAuditEvent;
  }) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx
        .update(inboxConversations)
        .set({ ...conversationPatch(input.patch), version: sql`${inboxConversations.version} + 1` })
        .where(
          and(
            scopeWhere(input.scope, inboxConversations),
            eq(inboxConversations.id, input.id),
            eq(inboxConversations.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!rows[0]) return undefined;
      const updated = conversation(rows[0]);
      await tx
        .insert(inboxAuditEvents)
        .values(auditInsert({ ...input.audit, resultingVersion: updated.version }));
      return updated;
    });
  }
  async listMessages(scope: InboxScope, conversationId: string) {
    return this.database.withTenantScope(scope, async (tx) =>
      (
        await tx
          .select()
          .from(inboxMessages)
          .where(
            and(scopeWhere(scope, inboxMessages), eq(inboxMessages.conversationId, conversationId)),
          )
          .orderBy(asc(inboxMessages.createdAt))
      ).map(message),
    );
  }
  async listMessagesByConversationIds(scope: InboxScope, conversationIds: readonly string[]) {
    if (conversationIds.length === 0) return new Map<string, InboxMessage[]>();
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .select()
        .from(inboxMessages)
        .where(and(scopeWhere(scope, inboxMessages), inArray(inboxMessages.conversationId, [...conversationIds])))
        .orderBy(asc(inboxMessages.createdAt));
      const grouped = new Map<string, InboxMessage[]>();
      for (const row of rows) {
        const values = grouped.get(row.conversationId) ?? [];
        values.push(message(row));
        grouped.set(row.conversationId, values);
      }
      return grouped;
    });
  }
  async findMessageByIdempotency(scope: InboxScope, conversationId: string, key: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .select()
        .from(inboxMessages)
        .where(
          and(
            scopeWhere(scope, inboxMessages),
            eq(inboxMessages.conversationId, conversationId),
            eq(inboxMessages.idempotencyKey, key),
          ),
        );
      return rows[0] ? message(rows[0]) : undefined;
    });
  }
  async createMessage(value: InboxMessage, audit: InboxAuditEvent) {
    return this.database.withTenantScope(value, async (tx) => {
      const rows = await tx
        .insert(inboxMessages)
        .values(messageInsert(value))
        .onConflictDoNothing()
        .returning();
      if (!rows[0]) {
        const existing = await tx
          .select()
          .from(inboxMessages)
          .where(
            and(
              scopeWhere(value, inboxMessages),
              eq(inboxMessages.conversationId, value.conversationId),
              eq(inboxMessages.idempotencyKey, value.idempotencyKey),
            ),
          );
        if (existing[0]) {
          const stored = message(existing[0]);
          if (
            stored.body !== value.body ||
            stored.direction !== value.direction ||
            JSON.stringify(stored.mentions) !== JSON.stringify(value.mentions)
          )
            throw new InboxError(
              'INBOX_IDEMPOTENCY_CONFLICT',
              'Idempotency-Key was used with another request.',
              409,
            );
          return stored;
        }
        throw new Error('INBOX_MESSAGE_WRITE_FAILED');
      }
      await tx.insert(inboxAuditEvents).values(auditInsert(audit));
      return message(rows[0]);
    });
  }
  async listQueues(scope: InboxScope) {
    return this.database.withTenantScope(scope, async (tx) =>
      (await tx.select().from(inboxQueues).where(scopeWhere(scope, inboxQueues))).map(queue),
    );
  }
  async createQueue(value: InboxQueue, auditEvent: InboxAuditEvent) {
    return this.database.withTenantScope(value, async (tx) => {
      const rows = await tx.insert(inboxQueues).values(value).returning().catch((error: unknown) => {
        // F0-B7: nome repetido na empresa (UNIQUE tenant/company/name) é conflito do cliente, não 500.
        if (isUniqueViolation(error, 'inbox_queues_tenant_id_company_id_name_key')) throw queueNameTakenError();
        throw error;
      });
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      if (!rows[0]) throw new Error('INBOX_QUEUE_WRITE_FAILED');
      return queue(rows[0]);
    });
  }
  async findQueue(scope: InboxScope, id: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .select()
        .from(inboxQueues)
        .where(and(scopeWhere(scope, inboxQueues), eq(inboxQueues.id, id)));
      return rows[0] ? queue(rows[0]) : undefined;
    });
  }
  async updateQueue(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxQueue>,
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      // FIX-F6-FINAL: o fuso muda a hora de atendimento da fila; a trilha guarda o de antes, lido com a linha travada.
      const [before] = patch.timezone === undefined ? [] : await tx
        .select({ timezone: inboxQueues.timezone })
        .from(inboxQueues)
        .where(and(scopeWhere(scope, inboxQueues), eq(inboxQueues.id, id)))
        .for('update');
      const rows = await tx
        .update(inboxQueues)
        .set(patch)
        .where(and(scopeWhere(scope, inboxQueues), eq(inboxQueues.id, id)))
        .returning();
      if (!rows[0]) return undefined;
      await tx.insert(inboxAuditEvents).values(auditInsert(before
        ? { ...auditEvent, metadata: { ...auditEvent.metadata, timezoneBefore: before.timezone, timezoneAfter: rows[0].timezone } }
        : auditEvent));
      return queue(rows[0]);
    });
  }
  async deleteQueue(scope: InboxScope, id: string, auditEvent: InboxAuditEvent) {
    return this.deactivate(inboxQueues, scope, id, auditEvent);
  }
  async listTeams(scope: InboxScope) {
    return this.database.withTenantScope(scope, async (tx) =>
      (await tx.select().from(inboxTeams).where(scopeWhere(scope, inboxTeams))).map(team),
    );
  }
  async saveTeam(value: InboxTeam, auditEvent: InboxAuditEvent) {
    return this.database.withTenantScope(value, async (tx) => {
      const rows = await tx.insert(inboxTeams).values(value).returning();
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      if (!rows[0]) throw new Error('INBOX_TEAM_WRITE_FAILED');
      return team(rows[0]);
    });
  }
  async updateTeam(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxTeam>,
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .update(inboxTeams)
        .set(patch)
        .where(and(scopeWhere(scope, inboxTeams), eq(inboxTeams.id, id)))
        .returning();
      if (!rows[0]) return undefined;
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      return team(rows[0]);
    });
  }
  async deleteTeam(scope: InboxScope, id: string, auditEvent: InboxAuditEvent) {
    return this.deactivate(inboxTeams, scope, id, auditEvent);
  }
  async listMembers(scope: InboxScope, queueId: string) {
    return this.database.withTenantScope(scope, async (tx) =>
      (
        await tx
          .select({ member: inboxTeamMembers, queueId: inboxTeams.queueId })
          .from(inboxTeamMembers)
          .innerJoin(
            inboxTeams,
            and(eq(inboxTeams.id, inboxTeamMembers.teamId), scopeWhere(scope, inboxTeams)),
          )
          .where(and(scopeWhere(scope, inboxTeamMembers), eq(inboxTeams.queueId, queueId)))
      ).map(({ member, queueId: memberQueueId }) => ({
        ...member,
        queueId: memberQueueId,
        availability: member.availability as InboxTeamMember['availability'],
      })),
    );
  }
  async saveMember(value: InboxTeamMember, auditEvent: InboxAuditEvent) {
    return this.database.withTenantScope(value, async (tx) => {
      const rows = await tx
        .insert(inboxTeamMembers)
        .values(value)
        .onConflictDoUpdate({
          target: [
            inboxTeamMembers.tenantId,
            inboxTeamMembers.companyId,
            inboxTeamMembers.teamId,
            inboxTeamMembers.actorId,
          ],
          set: { capacity: value.capacity, availability: value.availability },
        })
        .returning();
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      if (!rows[0]) throw new Error('INBOX_MEMBER_WRITE_FAILED');
      return {
        ...rows[0],
        queueId: value.queueId,
        availability: rows[0].availability as InboxTeamMember['availability'],
      };
    });
  }
  async deleteMember(scope: InboxScope, id: string, auditEvent: InboxAuditEvent) {
    return this.remove(inboxTeamMembers, scope, id, auditEvent);
  }
  async listBusinessHours(scope: InboxScope, queueId: string) {
    return this.database.withTenantScope(scope, async (tx) =>
      (
        await tx
          .select()
          .from(inboxBusinessHours)
          .where(
            and(scopeWhere(scope, inboxBusinessHours), eq(inboxBusinessHours.queueId, queueId)),
          )
      ).map((row) => row as InboxBusinessHour),
    );
  }
  async replaceBusinessHours(
    scope: InboxScope,
    queueId: string,
    values: InboxBusinessHour[],
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      await tx
        .delete(inboxBusinessHours)
        .where(and(scopeWhere(scope, inboxBusinessHours), eq(inboxBusinessHours.queueId, queueId)));
      if (values.length) await tx.insert(inboxBusinessHours).values(values);
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      return values;
    });
  }
  async listHolidays(scope: InboxScope, queueId: string) {
    return this.database.withTenantScope(
      scope,
      async (tx) =>
        (await tx
          .select()
          .from(inboxHolidays)
          .where(
            and(scopeWhere(scope, inboxHolidays), eq(inboxHolidays.queueId, queueId)),
          )) as InboxHoliday[],
    );
  }
  async saveHoliday(value: InboxHoliday, auditEvent: InboxAuditEvent) {
    return this.insert(inboxHolidays, value, auditEvent) as Promise<InboxHoliday>;
  }
  async updateHoliday(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxHoliday>,
    auditEvent: InboxAuditEvent,
  ) {
    return this.patchScoped(inboxHolidays, scope, id, patch, auditEvent) as Promise<
      InboxHoliday | undefined
    >;
  }
  async deleteHoliday(scope: InboxScope, id: string, auditEvent: InboxAuditEvent) {
    return this.remove(inboxHolidays, scope, id, auditEvent);
  }
  async listLabels(scope: InboxScope) {
    return this.database.withTenantScope(
      scope,
      async (tx) =>
        (await tx.select().from(inboxLabels).where(scopeWhere(scope, inboxLabels))) as InboxLabel[],
    );
  }
  async saveLabel(value: InboxLabel, auditEvent: InboxAuditEvent) {
    return this.insert(inboxLabels, value, auditEvent) as Promise<InboxLabel>;
  }
  async updateLabel(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxLabel>,
    auditEvent: InboxAuditEvent,
  ) {
    return this.patchScoped(inboxLabels, scope, id, patch, auditEvent) as Promise<
      InboxLabel | undefined
    >;
  }
  async deleteLabel(scope: InboxScope, id: string, auditEvent: InboxAuditEvent) {
    return this.remove(inboxLabels, scope, id, auditEvent);
  }
  async listMacros(scope: InboxScope) {
    return this.database.withTenantScope(
      scope,
      async (tx) =>
        (await tx.select().from(inboxMacros).where(scopeWhere(scope, inboxMacros))) as InboxMacro[],
    );
  }
  async saveMacro(value: InboxMacro, auditEvent: InboxAuditEvent) {
    return this.insert(inboxMacros, value, auditEvent) as Promise<InboxMacro>;
  }
  async updateMacro(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxMacro>,
    auditEvent: InboxAuditEvent,
  ) {
    return this.patchScoped(inboxMacros, scope, id, patch, auditEvent) as Promise<
      InboxMacro | undefined
    >;
  }
  async deleteMacro(scope: InboxScope, id: string, auditEvent: InboxAuditEvent) {
    return this.remove(inboxMacros, scope, id, auditEvent);
  }
  async activeAssignments(scope: InboxScope, actorId: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(inboxConversations)
        .where(
          and(
            scopeWhere(scope, inboxConversations),
            eq(inboxConversations.assigneeActorId, actorId),
            ne(inboxConversations.status, 'resolved'),
          ),
        );
      return Number(rows[0]?.total ?? 0);
    });
  }
  async recordAudit(event: InboxAuditEvent) {
    await this.database.withTenantScope(event, async (tx) => {
      await tx.insert(inboxAuditEvents).values(auditInsert(event));
    });
  }
  async findAuditByIdempotency(scope: InboxScope, conversationId: string, action: string, idempotencyHash: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select().from(inboxAuditEvents).where(and(
        scopeWhere(scope, inboxAuditEvents), eq(inboxAuditEvents.conversationId, conversationId),
        eq(inboxAuditEvents.action, action), eq(sql<string>`${inboxAuditEvents.metadata}->>'idempotencyHash'`, idempotencyHash),
      )).limit(1);
      return rows[0] ? audit(rows[0]) : undefined;
    });
  }
  async listAudit(
    scope: InboxScope,
    filters: { conversationId?: string; action?: string; limit?: number } = {},
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      const conditions = [scopeWhere(scope, inboxAuditEvents)];
      if (filters.conversationId)
        conditions.push(eq(inboxAuditEvents.conversationId, filters.conversationId));
      if (filters.action) conditions.push(eq(inboxAuditEvents.action, filters.action));
      return (
        await tx
          .select()
          .from(inboxAuditEvents)
          .where(and(...conditions))
          .orderBy(desc(inboxAuditEvents.createdAt))
          .limit(filters.limit ?? 100)
      ).map(audit);
    });
  }
  private async insert(
    table: typeof inboxHolidays | typeof inboxLabels | typeof inboxMacros,
    value: InboxHoliday | InboxLabel | InboxMacro,
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(value, async (tx) => {
      const rows = await tx
        .insert(table)
        .values(value as never)
        .returning();
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      if (!rows[0]) throw new Error('INBOX_WRITE_FAILED');
      return rows[0];
    });
  }
  private async remove(
    table: typeof inboxTeamMembers | typeof inboxHolidays | typeof inboxLabels | typeof inboxMacros,
    scope: InboxScope,
    id: string,
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .delete(table)
        .where(and(scopeWhere(scope, table), eq(table.id, id)))
        .returning({ id: table.id });
      if (!rows[0]) return false;
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      return true;
    });
  }
  private async patchScoped(
    table: typeof inboxHolidays | typeof inboxLabels | typeof inboxMacros,
    scope: InboxScope,
    id: string,
    patch: Record<string, unknown>,
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .update(table)
        .set(patch)
        .where(and(scopeWhere(scope, table), eq(table.id, id)))
        .returning();
      if (!rows[0]) return undefined;
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      return rows[0];
    });
  }
  private async deactivate(
    table: typeof inboxQueues | typeof inboxTeams,
    scope: InboxScope,
    id: string,
    auditEvent: InboxAuditEvent,
  ) {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx
        .update(table)
        .set({ active: false })
        .where(and(scopeWhere(scope, table), eq(table.id, id), eq(table.active, true)))
        .returning({ id: table.id });
      if (!rows[0]) return false;
      await tx.insert(inboxAuditEvents).values(auditInsert(auditEvent));
      return true;
    });
  }
}

type ScopedTable = { tenantId: AnyPgColumn; companyId: AnyPgColumn };
const scopeWhere = (scope: InboxScope, table: ScopedTable) =>
  and(eq(table.tenantId, scope.tenantId), eq(table.companyId, scope.companyId));
const conversation = (row: typeof inboxConversations.$inferSelect): InboxConversation => ({
  id: row.id,
  tenantId: row.tenantId,
  companyId: row.companyId,
  queueId: row.queueId,
  customerName: row.customerName,
  channel: row.channel as InboxConversation['channel'],
  status: row.status as InboxConversation['status'],
  priority: row.priority as InboxConversation['priority'],
  version: row.version,
  unreadCount: row.unreadCount,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  ...(row.assigneeActorId ? { assigneeActorId: row.assigneeActorId } : {}),
  ...(row.assigneeTeamId ? { assigneeTeamId: row.assigneeTeamId } : {}),
  ...(row.firstResponseDueAt ? { firstResponseDueAt: row.firstResponseDueAt } : {}),
  ...(row.resolutionDueAt ? { resolutionDueAt: row.resolutionDueAt } : {}),
  ...(row.firstRespondedAt ? { firstRespondedAt: row.firstRespondedAt } : {}),
  ...(row.resolvedAt ? { resolvedAt: row.resolvedAt } : {}),
});
const conversationInsert = (value: InboxConversation): typeof inboxConversations.$inferInsert => ({
  ...value,
  assigneeActorId: value.assigneeActorId ?? null,
  assigneeTeamId: value.assigneeTeamId ?? null,
  firstResponseDueAt: value.firstResponseDueAt ?? null,
  resolutionDueAt: value.resolutionDueAt ?? null,
  firstRespondedAt: value.firstRespondedAt ?? null,
  resolvedAt: value.resolvedAt ?? null,
});
const conversationPatch = (
  patch: InboxConversationPatch,
): Partial<typeof inboxConversations.$inferInsert> => ({
  ...(patch.status ? { status: patch.status } : {}),
  ...(patch.priority ? { priority: patch.priority } : {}),
  ...(patch.updatedAt ? { updatedAt: patch.updatedAt } : {}),
  ...(patch.unreadCount !== undefined ? { unreadCount: patch.unreadCount } : {}),
  ...('assigneeActorId' in patch ? { assigneeActorId: patch.assigneeActorId ?? null } : {}),
  ...(patch.resolvedAt ? { resolvedAt: patch.resolvedAt } : {}),
});
const message = (row: typeof inboxMessages.$inferSelect): InboxMessage => ({
  id: row.id,
  tenantId: row.tenantId,
  companyId: row.companyId,
  conversationId: row.conversationId,
  direction: row.direction as InboxMessage['direction'],
  kind: row.kind as InboxMessage['kind'],
  body: row.body,
  mentions: row.mentions,
  deliveryStatus: row.deliveryStatus as InboxMessage['deliveryStatus'],
  idempotencyKey: row.idempotencyKey,
  createdAt: row.createdAt,
  ...(row.authorActorId ? { authorActorId: row.authorActorId } : {}),
  ...(row.mediaAssetId ? { mediaAssetId: row.mediaAssetId } : {}),
  ...(row.resendOfMessageId ? { resendOfMessageId: row.resendOfMessageId } : {}),
});
const messageInsert = (value: InboxMessage): typeof inboxMessages.$inferInsert => ({
  ...value,
  authorActorId: value.authorActorId ?? null,
});
const queue = (row: typeof inboxQueues.$inferSelect): InboxQueue => ({
  ...row,
  routingMode: row.routingMode as InboxQueue['routingMode'],
});
const team = (row: typeof inboxTeams.$inferSelect): InboxTeam => ({ ...row });
const audit = (row: typeof inboxAuditEvents.$inferSelect): InboxAuditEvent => ({
  id: row.id,
  tenantId: row.tenantId,
  companyId: row.companyId,
  actorId: row.actorId,
  action: row.action,
  metadata: row.metadata,
  createdAt: row.createdAt,
  ...(row.conversationId ? { conversationId: row.conversationId } : {}),
  ...(row.expectedVersion === null ? {} : { expectedVersion: row.expectedVersion }),
  ...(row.resultingVersion === null ? {} : { resultingVersion: row.resultingVersion }),
});
const auditInsert = (value: InboxAuditEvent): typeof inboxAuditEvents.$inferInsert => ({
  ...value,
  conversationId: value.conversationId ?? null,
  expectedVersion: value.expectedVersion ?? null,
  resultingVersion: value.resultingVersion ?? null,
});
