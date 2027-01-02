import type { ConversationQuery, InboxRepository } from './inbox.repository.js';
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

const scoped = (a: InboxScope, b: InboxScope) =>
  a.tenantId === b.tenantId && a.companyId === b.companyId;
const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryInboxRepository implements InboxRepository {
  conversations: InboxConversation[] = [];
  messages: InboxMessage[] = [];
  queues: InboxQueue[] = [];
  members: InboxTeamMember[] = [];
  teams: InboxTeam[] = [];
  businessHours: InboxBusinessHour[] = [];
  holidays: InboxHoliday[] = [];
  labels: InboxLabel[] = [];
  macros: InboxMacro[] = [];
  audit: InboxAuditEvent[] = [];
  async listConversations(scope: InboxScope, query: ConversationQuery = {}) {
    return copy(
      this.conversations
        .filter((item) => scoped(item, scope) && (query.assigneeActorId === undefined || item.assigneeActorId === query.assigneeActorId))
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        .slice(query.window?.offset ?? 0, query.window ? query.window.offset + query.window.limit : undefined),
    );
  }
  async findConversation(scope: InboxScope, id: string) {
    const value = this.conversations.find((item) => scoped(item, scope) && item.id === id);
    return value ? copy(value) : undefined;
  }
  async listAttachmentAssignees(scope: InboxScope, mediaAssetId: string) {
    const ids = new Set(this.messages.filter((item) => scoped(item, scope) && item.mediaAssetId === mediaAssetId).map((item) => item.conversationId));
    return this.conversations.filter((item) => scoped(item, scope) && ids.has(item.id)).map((item) => item.assigneeActorId ?? null);
  }
  async createConversation(value: InboxConversation, audit: InboxAuditEvent) {
    this.conversations.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async compareAndSwapConversation(
    input: Parameters<InboxRepository['compareAndSwapConversation']>[0],
  ) {
    const index = this.conversations.findIndex(
      (item) =>
        scoped(item, input.scope) && item.id === input.id && item.version === input.expectedVersion,
    );
    if (index < 0) return undefined;
    const current = this.conversations[index]!;
    const { assigneeActorId, ...patch } = copy(input.patch);
    const next: InboxConversation = {
      ...current,
      ...patch,
      version: current.version + 1,
      ...(assigneeActorId ? { assigneeActorId } : {}),
    };
    if (assigneeActorId === null) delete next.assigneeActorId;
    this.conversations[index] = next;
    this.audit.push(copy({ ...input.audit, resultingVersion: next.version }));
    return copy(next);
  }
  async listMessages(scope: InboxScope, conversationId: string) {
    return copy(
      this.messages
        .filter((item) => scoped(item, scope) && item.conversationId === conversationId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    );
  }
  async listMessagesByConversationIds(scope: InboxScope, conversationIds: readonly string[]) {
    const wanted = new Set(conversationIds);
    const grouped = new Map<string, InboxMessage[]>();
    for (const message of this.messages) {
      if (!scoped(message, scope) || !wanted.has(message.conversationId)) continue;
      const messages = grouped.get(message.conversationId) ?? [];
      messages.push(message);
      grouped.set(message.conversationId, messages);
    }
    for (const messages of grouped.values()) {
      messages.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    }
    return copy(grouped);
  }
  async findMessageByIdempotency(scope: InboxScope, conversationId: string, key: string) {
    const value = this.messages.find(
      (item) =>
        scoped(item, scope) &&
        item.conversationId === conversationId &&
        item.idempotencyKey === key,
    );
    return value ? copy(value) : undefined;
  }
  async createMessage(value: InboxMessage, audit: InboxAuditEvent) {
    this.messages.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async listQueues(scope: InboxScope) {
    return copy(this.queues.filter((item) => scoped(item, scope)));
  }
  async createQueue(value: InboxQueue, audit: InboxAuditEvent) {
    // F0-B7: espelha o UNIQUE (tenant_id, company_id, name) do banco.
    if (this.queues.some((item) => item.tenantId === value.tenantId && item.companyId === value.companyId && item.name === value.name)) {
      throw new InboxError('INBOX_QUEUE_NAME_TAKEN', 'A queue with this name already exists.', 409);
    }
    this.queues.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async findQueue(scope: InboxScope, id: string) {
    const value = this.queues.find((item) => scoped(item, scope) && item.id === id);
    return value ? copy(value) : undefined;
  }
  async updateQueue(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxQueue>,
    audit: InboxAuditEvent,
  ) {
    // FIX-F6-FINAL: como no Postgres, a trilha guarda o fuso de antes e o de depois.
    const before = this.queues.find((item) => scoped(item, scope) && item.id === id);
    const event = patch.timezone === undefined || !before ? audit : { ...audit, metadata: { ...audit.metadata, timezoneBefore: before.timezone, timezoneAfter: patch.timezone } };
    return this.update(this.queues, scope, id, patch, event);
  }
  async deleteQueue(scope: InboxScope, id: string, audit: InboxAuditEvent) {
    const value = this.queues.find((item) => scoped(item, scope) && item.id === id);
    if (!value || !value.active) return false;
    value.active = false;
    this.audit.push(copy(audit));
    return true;
  }
  async listTeams(scope: InboxScope) {
    return copy(this.teams.filter((item) => scoped(item, scope)));
  }
  async saveTeam(value: InboxTeam, audit: InboxAuditEvent) {
    this.teams.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async updateTeam(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxTeam>,
    audit: InboxAuditEvent,
  ) {
    return this.update(this.teams, scope, id, patch, audit);
  }
  async deleteTeam(scope: InboxScope, id: string, audit: InboxAuditEvent) {
    const value = this.teams.find((item) => scoped(item, scope) && item.id === id);
    if (!value || !value.active) return false;
    value.active = false;
    this.audit.push(copy(audit));
    return true;
  }
  async listMembers(scope: InboxScope, queueId: string) {
    return copy(this.members.filter((item) => scoped(item, scope) && item.queueId === queueId));
  }
  async saveMember(value: InboxTeamMember, audit: InboxAuditEvent) {
    const index = this.members.findIndex(
      (item) =>
        scoped(item, value) && item.teamId === value.teamId && item.actorId === value.actorId,
    );
    if (index >= 0) this.members[index] = copy({ ...this.members[index], ...value });
    else this.members.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async deleteMember(scope: InboxScope, id: string, audit: InboxAuditEvent) {
    return this.remove(this.members, scope, id, audit);
  }
  async listBusinessHours(scope: InboxScope, queueId: string) {
    return copy(
      this.businessHours.filter((item) => scoped(item, scope) && item.queueId === queueId),
    );
  }
  async replaceBusinessHours(
    scope: InboxScope,
    queueId: string,
    values: InboxBusinessHour[],
    audit: InboxAuditEvent,
  ) {
    this.businessHours = this.businessHours.filter(
      (item) => !scoped(item, scope) || item.queueId !== queueId,
    );
    this.businessHours.push(...copy(values));
    this.audit.push(copy(audit));
    return copy(values);
  }
  async listHolidays(scope: InboxScope, queueId: string) {
    return copy(this.holidays.filter((item) => scoped(item, scope) && item.queueId === queueId));
  }
  async saveHoliday(value: InboxHoliday, audit: InboxAuditEvent) {
    this.holidays.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async updateHoliday(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxHoliday>,
    audit: InboxAuditEvent,
  ) {
    return this.update(this.holidays, scope, id, patch, audit);
  }
  async deleteHoliday(scope: InboxScope, id: string, audit: InboxAuditEvent) {
    return this.remove(this.holidays, scope, id, audit);
  }
  async listLabels(scope: InboxScope) {
    return copy(this.labels.filter((item) => scoped(item, scope)));
  }
  async saveLabel(value: InboxLabel, audit: InboxAuditEvent) {
    this.labels.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async updateLabel(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxLabel>,
    audit: InboxAuditEvent,
  ) {
    return this.update(this.labels, scope, id, patch, audit);
  }
  async deleteLabel(scope: InboxScope, id: string, audit: InboxAuditEvent) {
    return this.remove(this.labels, scope, id, audit);
  }
  async listMacros(scope: InboxScope) {
    return copy(this.macros.filter((item) => scoped(item, scope)));
  }
  async saveMacro(value: InboxMacro, audit: InboxAuditEvent) {
    this.macros.push(copy(value));
    this.audit.push(copy(audit));
    return copy(value);
  }
  async updateMacro(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxMacro>,
    audit: InboxAuditEvent,
  ) {
    return this.update(this.macros, scope, id, patch, audit);
  }
  async deleteMacro(scope: InboxScope, id: string, audit: InboxAuditEvent) {
    return this.remove(this.macros, scope, id, audit);
  }
  async activeAssignments(scope: InboxScope, actorId: string) {
    return this.conversations.filter(
      (item) =>
        scoped(item, scope) && item.assigneeActorId === actorId && item.status !== 'resolved',
    ).length;
  }
  async recordAudit(event: InboxAuditEvent) {
    this.audit.push(copy(event));
  }
  async findAuditByIdempotency(scope: InboxScope, conversationId: string, action: string, idempotencyHash: string) {
    const found = this.audit.find((event) => scoped(event, scope) && event.conversationId === conversationId
      && event.action === action && event.metadata.idempotencyHash === idempotencyHash);
    return found ? copy(found) : undefined;
  }
  async listAudit(
    scope: InboxScope,
    filters: { conversationId?: string; action?: string; limit?: number } = {},
  ) {
    return copy(
      this.audit
        .filter(
          (item) =>
            scoped(item, scope) &&
            (!filters.conversationId || item.conversationId === filters.conversationId) &&
            (!filters.action || item.action === filters.action),
        )
        .slice(-(filters.limit ?? 100)),
    );
  }
  private async update<T extends InboxScope & { id: string }>(
    items: T[],
    scope: InboxScope,
    id: string,
    patch: Partial<T>,
    audit: InboxAuditEvent,
  ) {
    const index = items.findIndex((item) => scoped(item, scope) && item.id === id);
    if (index < 0) return undefined;
    items[index] = copy({ ...items[index]!, ...patch });
    this.audit.push(copy(audit));
    return copy(items[index]!);
  }
  private async remove<T extends InboxScope & { id: string }>(
    items: T[],
    scope: InboxScope,
    id: string,
    audit: InboxAuditEvent,
  ) {
    const index = items.findIndex((item) => scoped(item, scope) && item.id === id);
    if (index < 0) return false;
    items.splice(index, 1);
    this.audit.push(copy(audit));
    return true;
  }
}
