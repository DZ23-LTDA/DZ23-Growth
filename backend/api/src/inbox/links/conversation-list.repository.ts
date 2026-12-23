import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { addBusinessMinutes } from '../inbox-sla.js';
import { InboxError } from '../inbox.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service.js';
import type { BusinessWindow, InboxChannel, InboxPriority, InboxScope, InboxStatus } from '../inbox.types.js';

/**
 * F7-B2: lista de conversas por cursor e tempo de primeira resposta da fila (R-F7-22). A rota antiga, sem página, continua como é.
 *
 * A ordem é a da última atividade. A primeira página fixa um instante (`asOf`, relógio do banco) e as seguintes só contam as
 * mensagens que já tinham chegado nele: mensagem nova no meio não faz conversa sumir nem repetir. O instante usa `received_at`, a
 * hora em que a linha entrou aqui; `created_at` é a hora do provedor e pode vir atrasada.
 */
export type ConversationListFilter = { status?: InboxStatus; channel?: InboxChannel; queueId?: string; priority?: InboxPriority; /** `null` = sem responsável. */ assigneeActorId?: string | null };
export type ConversationListItem = {
  id: string; customerName: string; channel: InboxChannel; status: InboxStatus; priority: InboxPriority; queueId: string; assigneeActorId: string | null;
  version: number; unreadCount: number; createdAt: string; lastActivityAt: string; firstResponseDueAt: string | null; firstRespondedAt: string | null;
  resolutionDueAt: string | null; resolvedAt: string | null;
  /** `null` = a conversa não tem prazo: a tela não mostra atraso. */
  firstResponseLate: boolean | null; resolutionLate: boolean | null;
};
export type ConversationListPage = { items: ConversationListItem[]; nextCursor: string | null };
/** `ownerId`: só as conversas atribuídas a esta pessoa ("só as suas"), além do filtro pedido. */
export type ConversationListQuery = { filter: ConversationListFilter; ownerId?: string; cursor?: string; limit: number };

export interface ConversationListRepository {
  page(scope: InboxScope, query: ConversationListQuery): Promise<ConversationListPage>;
  /** `undefined` = fila inexistente nesta empresa. */
  responseTime(scope: InboxScope, queueId: string): Promise<{ minutes: number | null } | undefined>;
  setResponseTime(scope: InboxScope, queueId: string, minutes: number | null, actorId: string): Promise<{ minutes: number | null } | undefined>;
}

type Position = { asOf: string; at: string; id: string };
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const filterHash = (filter: ConversationListFilter) => createHash('sha256')
  .update(JSON.stringify([filter.status, filter.channel, filter.queueId, filter.priority, filter.assigneeActorId === null ? { none: true } : filter.assigneeActorId].map((value) => value ?? '')))
  .digest('hex').slice(0, 16);

export function encodeListCursor(position: Position, filter: ConversationListFilter): string {
  return Buffer.from(JSON.stringify({ v: 1, ...position, f: filterHash(filter) })).toString('base64url');
}

/** O cursor não é segredo nem dá acesso: a empresa e o "só as suas" vêm sempre da sessão. */
export function decodeListCursor(cursor: string, filter: ConversationListFilter): Position {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    value = null;
  }
  const { v, asOf, at, id, f } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (v !== 1 || typeof asOf !== 'string' || !STAMP.test(asOf) || typeof at !== 'string' || !STAMP.test(at) || typeof id !== 'string' || !UUID.test(id) || f !== filterHash(filter)) {
    throw new InboxError('INBOX_CURSOR_INVALID', 'Esta lista mudou. Comece de novo pela primeira página.', 400);
  }
  return { asOf, at, id };
}

/** Sem prazo → `null`. Com prazo, compara com a hora em que aconteceu ou, se ainda não aconteceu, com agora. */
export function isLate(due: Date | null, done: Date | null, now: Date): boolean | null {
  return due ? (done ?? now) > due : null;
}

const ALWAYS_OPEN: BusinessWindow[] = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '00:00', closesAt: '24:00' }));

/** Vencimento da primeira resposta: minutos de atendimento da fila, no fuso da empresa. `null` = sem prazo. */
export function firstResponseDueAt(input: {
  minutes: number | null; timezone: string; windows: BusinessWindow[]; holidays: string[]; startsAt: Date; /** Quando o DZ23 recebeu. */ receivedAt: Date;
}): Date | null {
  const { minutes, timezone, holidays } = input;
  if (minutes === null) return null;
  const windows = input.windows.length > 0 ? input.windows.map((item) => ({ weekday: item.weekday, opensAt: item.opensAt.slice(0, 5), closesAt: item.closesAt.slice(0, 5) })) : ALWAYS_OPEN;
  const from = (start: Date) => addBusinessMinutes({ timezone, windows, holidays, start, minutes });
  try {
    const due = from(input.startsAt);
    // Aviso que chegou com atraso: contar da hora da mensagem já nasceria vencido (a mesma regra da reabertura, R-F7-20).
    return due > input.receivedAt ? due : from(input.receivedAt);
  } catch (error) {
    if (error instanceof Error && error.message === 'INBOX_SLA_WINDOW_NOT_REACHABLE') return null;
    throw error;
  }
}

type Client = { execute(query: SQL): Promise<{ rows: unknown[] }> };

/** O mesmo, com a configuração lida na transação de quem cria ou reabre a conversa. */
export async function firstResponseDue(tx: Client, scope: InboxScope, queueId: string, at: { startsAt: Date; receivedAt: Date }): Promise<Date | null> {
  const own = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
  const [queue] = (await tx.execute(sql`SELECT first_response_minutes AS minutes FROM inbox_queues WHERE ${own} AND id = ${queueId}::uuid`)).rows as Array<{ minutes: number | null }>;
  if (!queue || queue.minutes === null) return null;
  const windows = (await tx.execute(sql`SELECT weekday, opens_at::text AS "opensAt", closes_at::text AS "closesAt" FROM inbox_business_hours WHERE ${own} AND queue_id = ${queueId}::uuid`)).rows as BusinessWindow[];
  const holidays = (await tx.execute(sql`SELECT holiday_date::text AS date FROM inbox_holidays WHERE ${own} AND queue_id = ${queueId}::uuid`)).rows as Array<{ date: string }>;
  return firstResponseDueAt({ minutes: queue.minutes, timezone: await readCompanyTimeZone(tx, { tenantId: scope.tenantId, companyId: scope.companyId }), windows, holidays: holidays.map((row) => row.date), ...at });
}

type Row = {
  id: string; customer_name: string; channel: InboxChannel; status: InboxStatus; priority: InboxPriority; queue_id: string; assignee_actor_id: string | null;
  version: string | number; unread_count: number; created_at: string | Date; first_response_due_at: string | Date | null; first_responded_at: string | Date | null;
  resolution_due_at: string | Date | null; resolved_at: string | Date | null; as_of: string; at: string;
};

export class PostgresConversationListRepository implements ConversationListRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>, private readonly now: () => Date = () => new Date()) {}

  async page(scope: InboxScope, { filter, ownerId, cursor, limit }: ConversationListQuery): Promise<ConversationListPage> {
    const from = cursor ? decodeListCursor(cursor, filter) : null;
    const where = [
      sql`conversation.tenant_id = ${scope.tenantId}`, sql`conversation.company_id = ${scope.companyId}`,
      ...(ownerId === undefined ? [] : [sql`conversation.assignee_actor_id = ${ownerId}`]),
      ...(filter.status ? [sql`conversation.status = ${filter.status}`] : []),
      ...(filter.channel ? [sql`conversation.channel = ${filter.channel}`] : []),
      ...(filter.queueId ? [sql`conversation.queue_id = ${filter.queueId}::uuid`] : []),
      ...(filter.priority ? [sql`conversation.priority = ${filter.priority}`] : []),
      ...(filter.assigneeActorId === undefined ? [] : [filter.assigneeActorId === null ? sql`conversation.assignee_actor_id IS NULL` : sql`conversation.assignee_actor_id = ${filter.assigneeActorId}`]),
      ...(from ? [sql`(activity.at, conversation.id) < (${from.at}::timestamptz, ${from.id}::uuid)`] : []),
    ];
    const rows = await this.database.withTenantScope(scope, async (tx) => (await tx.execute(sql`
      WITH moment AS MATERIALIZED (SELECT ${from ? sql`${from.asOf}::timestamptz` : sql`clock_timestamp()`} AS as_of)
      SELECT conversation.id, conversation.customer_name, conversation.channel, conversation.status, conversation.priority, conversation.queue_id,
             conversation.assignee_actor_id, conversation.version, conversation.unread_count, conversation.created_at, conversation.first_response_due_at,
             conversation.first_responded_at, conversation.resolution_due_at, conversation.resolved_at, moment.as_of::text AS as_of, activity.at::text AS at
        FROM inbox_conversations AS conversation
        CROSS JOIN moment
        CROSS JOIN LATERAL (
          SELECT GREATEST(conversation.created_at, (
            SELECT max(message.created_at) FROM inbox_messages AS message
             WHERE message.tenant_id = conversation.tenant_id AND message.company_id = conversation.company_id
               AND message.conversation_id = conversation.id AND message.received_at <= moment.as_of)) AS at
        ) AS activity
       WHERE ${sql.join(where, sql` AND `)}
       ORDER BY activity.at DESC, conversation.id DESC
       LIMIT ${limit + 1}`)).rows as Row[]);
    const shown = rows.slice(0, limit);
    const last = shown.at(-1);
    const now = this.now();
    return { items: shown.map((row) => listItem(row, now)), nextCursor: rows.length > limit && last ? encodeListCursor({ asOf: last.as_of, at: last.at, id: last.id }, filter) : null };
  }

  responseTime(scope: InboxScope, queueId: string) {
    return this.database.withTenantScope(scope, async (tx) => (await tx.execute(sql`
      SELECT first_response_minutes AS minutes FROM inbox_queues
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${queueId}::uuid`)).rows[0] as { minutes: number | null } | undefined);
  }

  /** Vale para a conversa que nascer ou reabrir daqui em diante; prazo já marcado não muda. */
  setResponseTime(scope: InboxScope, queueId: string, minutes: number | null, actorId: string) {
    return this.database.withTenantScope(scope, async (tx) => {
      const [before] = (await tx.execute(sql`
        SELECT first_response_minutes AS minutes FROM inbox_queues
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${queueId}::uuid FOR UPDATE`)).rows as Array<{ minutes: number | null }>;
      if (!before || before.minutes === minutes) return before;
      await tx.execute(sql`
        UPDATE inbox_queues SET first_response_minutes = ${minutes}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${queueId}::uuid`);
      await tx.execute(sql`
        INSERT INTO inbox_audit_events (id, tenant_id, company_id, actor_id, action, metadata, created_at)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${actorId}, 'queue.response_time_changed',
                ${JSON.stringify({ queueId, fromMinutes: before.minutes, toMinutes: minutes })}::jsonb, now())`);
      return { minutes };
    });
  }
}

function listItem(row: Row, now: Date): ConversationListItem {
  const date = (value: string | Date | null) => (value === null ? null : new Date(value));
  const iso = (value: string | Date | null) => date(value)?.toISOString() ?? null;
  return {
    id: row.id, customerName: row.customer_name, channel: row.channel, status: row.status, priority: row.priority, queueId: row.queue_id, assigneeActorId: row.assignee_actor_id,
    version: Number(row.version), unreadCount: row.unread_count, createdAt: new Date(row.created_at).toISOString(), lastActivityAt: new Date(row.at).toISOString(),
    firstResponseDueAt: iso(row.first_response_due_at), firstRespondedAt: iso(row.first_responded_at), resolutionDueAt: iso(row.resolution_due_at), resolvedAt: iso(row.resolved_at),
    firstResponseLate: isLate(date(row.first_response_due_at), date(row.first_responded_at), now), resolutionLate: isLate(date(row.resolution_due_at), date(row.resolved_at), now),
  };
}
