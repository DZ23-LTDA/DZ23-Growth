import { sql } from 'drizzle-orm';

import { recordAuditInForeignTransaction } from '../../audit-trail/audit-writer.js';

import type { AuditEvent, AuditRequest, AuditSink } from '../../audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { DatabaseService } from '../../database/database.service.js';
import type { ScheduleFrequency } from './occurrences.js';

/**
 * F6-E1 (REQ-F6-018 a REQ-F6-022; R-F6-21; ADR-0009 §2.9): os envios agendados no banco — `report_schedules`,
 * `report_schedule_recipients`, `report_schedule_events` e `report_deliveries` (B1) e `report_delivery_reservations`
 * (20261222000500).
 *
 * - Tudo roda na transação da empresa (`withTenantScope`, RLS) e ainda filtra por inquilino e empresa.
 * - Destinatários, eventos, reservas e entregas são só-inserção; o agendamento só muda as colunas liberadas pela B1.
 * - `lock` trava a linha do agendamento: editar, autorizar, pausar, suspender, reservar e avançar a ocorrência ficam em fila,
 *   então nenhuma reserva nasce com a versão que outra transação acabou de trocar.
 * - `reserve` não reserva de novo a mesma ocorrência para a mesma pessoa, nem noutra versão do agendamento.
 * - `insertDelivery` grava o resultado com o id da reserva; sem reserva própria, recusa se alguém já reservou (o e-mail pode
 *   ter saído).
 */
export type CompanyScope = { tenantId: string; companyId: string };
export type ScheduleStatus = 'aguardando_autorizacao' | 'ativo' | 'pausado' | 'suspenso' | 'encerrado';
export type ScheduleEventKind = 'criado' | 'editado' | 'autorizado' | 'pausado' | 'retomado' | 'suspenso' | 'encerrado';
export type DeliveryStatus = 'enviada' | 'pulada' | 'falhou' | 'incerta';
export type ScheduleSource = { kind: 'biblioteca'; reportKey: string } | { kind: 'personalizado'; definitionId: string; definitionVersion: number };

export interface StoredSchedule extends CompanyScope {
  id: string;
  ownerId: string;
  name: string;
  source: ScheduleSource;
  filters: Record<string, unknown>;
  format: string;
  frequency: ScheduleFrequency;
  weekday: number | null;
  monthDay: number | null;
  /** `HH:MM`. */
  localTime: string;
  timeZone: string;
  status: ScheduleStatus;
  authorizationHash: string | null;
  authorizedBy: string | null;
  authorizedAt: string | null;
  suspendedReason: string | null;
  version: number;
  nextOccurrenceAt: string | null;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
  /** Os destinatários da versão atual, em ordem. */
  recipients: string[];
}

export interface StoredScheduleEvent {
  id: string;
  scheduleId: string;
  kind: ScheduleEventKind;
  actorId: string;
  scheduleVersion: number;
  previewHash: string | null;
  reason: string | null;
  createdAt: string;
}

export interface StoredReservation {
  id: string;
  scheduleId: string;
  scheduleVersion: number;
  occurrenceKey: string;
  recipientUserId: string;
  exportId: string | null;
  createdAt: string;
  createdBy: string;
}

export interface StoredDelivery {
  id: string;
  scheduleId: string;
  scheduleVersion: number;
  occurrenceKey: string;
  recipientUserId: string;
  status: DeliveryStatus;
  reason: string | null;
  exportId: string | null;
  provider: string | null;
  providerMessageId: string | null;
  bodySha256: string | null;
  createdAt: string;
  createdBy: string;
}

/** Pessoa com vínculo ATIVO na empresa. */
export interface ScheduleMember {
  name: string | null;
  email: string | null;
  /** A conta da pessoa está ativa (conta suspensa não recebe). */
  userActive: boolean;
}

export interface ReportScheduleRepository<Tx> {
  /** `false` = a chave de idempotência dessa pessoa já existe. Grava também os destinatários da versão. */
  insert(tx: Tx, row: StoredSchedule): Promise<boolean>;
  findByKey(tx: Tx, scope: CompanyScope, ownerId: string, key: string): Promise<StoredSchedule | null>;
  get(tx: Tx, scope: CompanyScope, id: string): Promise<StoredSchedule | null>;
  /** Trava a linha até o fim da transação e devolve como ela está agora. */
  lock(tx: Tx, scope: CompanyScope, id: string): Promise<StoredSchedule | null>;
  /** Mais novos primeiro. `visibleTo`: só os dessa pessoa e aqueles de que ela é destinatária na versão atual. */
  list(tx: Tx, scope: CompanyScope, filter: { visibleTo?: string; limit: number }): Promise<StoredSchedule[]>;
  /** FIX-REV-B (B7): os envios não encerrados de um relatório personalizado, de qualquer dono e versão. */
  openByDefinition(tx: Tx, scope: CompanyScope, definitionId: string): Promise<StoredSchedule[]>;
  /** Grava as colunas editáveis de uma linha travada; versão nova grava a lista de destinatários dela. */
  save(tx: Tx, row: StoredSchedule, previousVersion: number): Promise<void>;
  addEvent(tx: Tx, scope: CompanyScope, event: StoredScheduleEvent): Promise<void>;
  /** Só quem tem vínculo ativo com a empresa aparece no resultado. */
  members(tx: Tx, scope: CompanyScope, userIds: readonly string[]): Promise<Map<string, ScheduleMember>>;
  /** Ativos com ocorrência vencida, os mais atrasados primeiro. */
  due(tx: Tx, scope: CompanyScope, now: Date, limit: number): Promise<StoredSchedule[]>;
  /** `false` = já reservada ou já entregue. */
  reserve(tx: Tx, scope: CompanyScope, row: StoredReservation): Promise<boolean>;
  /** `false` = já há resultado, ou uma reserva de outra rodada. */
  insertDelivery(tx: Tx, scope: CompanyScope, row: StoredDelivery): Promise<boolean>;
  /** Pessoas com reserva ou entrega nessa ocorrência. */
  handled(tx: Tx, scope: CompanyScope, scheduleId: string, occurrenceKey: string): Promise<Set<string>>;
  /** Reservas sem resultado criadas antes de `before`. */
  orphans(tx: Tx, scope: CompanyScope, before: Date, limit: number): Promise<StoredReservation[]>;
  deliveries(tx: Tx, scope: CompanyScope, scheduleId: string, filter: { recipient?: string; limit: number; offset: number }): Promise<{ items: StoredDelivery[]; total: number }>;
}

export interface ReportScheduleBackend<Tx> {
  readonly repository: ReportScheduleRepository<Tx>;
  transaction<T>(scope: CompanyScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Grava o evento da trilha NA MESMA transação da escrita. */
  recordAudit(sink: AuditSink, request: AuditRequest, event: AuditEvent, tx: Tx): Promise<void>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

function rowsOf(result: unknown): Row[] {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Row[]) : [];
}
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const integer = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const objectOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const textArray = (values: readonly string[]) => sql`ARRAY(SELECT pg_catalog.jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;

const SCHEDULE = sql.raw(`s.id::text AS id, s.tenant_id, s.company_id, s.owner_id, s.name, s.source_kind, s.report_key, s.definition_id::text AS definition_id, s.definition_version,
  s.filters, s.format, s.frequency, s.weekday, s.month_day, pg_catalog.to_char(s.local_time, 'HH24:MI') AS local_time, s.time_zone, s.status, s.authorization_hash, s.authorized_by,
  s.authorized_at, s.suspended_reason, s.version, s.next_occurrence_at, s.idempotency_key, s.request_fingerprint, s.created_at, s.updated_at, s.created_by, s.updated_by,
  (SELECT COALESCE(pg_catalog.jsonb_agg(r.user_id ORDER BY r.user_id), '[]'::jsonb) FROM public.report_schedule_recipients AS r
    WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.schedule_id = s.id AND r.schedule_version = s.version) AS recipients`);

function toSchedule(raw: Row): StoredSchedule {
  return {
    id: String(raw.id), tenantId: String(raw.tenant_id), companyId: String(raw.company_id), ownerId: String(raw.owner_id), name: String(raw.name),
    source: raw.source_kind === 'personalizado'
      ? { kind: 'personalizado', definitionId: String(raw.definition_id), definitionVersion: Number(raw.definition_version) }
      : { kind: 'biblioteca', reportKey: String(raw.report_key) },
    filters: objectOf(raw.filters), format: String(raw.format), frequency: String(raw.frequency) as ScheduleFrequency, weekday: integer(raw.weekday), monthDay: integer(raw.month_day),
    localTime: String(raw.local_time), timeZone: String(raw.time_zone), status: String(raw.status) as ScheduleStatus, authorizationHash: text(raw.authorization_hash),
    authorizedBy: text(raw.authorized_by), authorizedAt: isoOrNull(raw.authorized_at), suspendedReason: text(raw.suspended_reason), version: Number(raw.version),
    nextOccurrenceAt: isoOrNull(raw.next_occurrence_at), idempotencyKey: text(raw.idempotency_key), requestFingerprint: text(raw.request_fingerprint),
    createdAt: iso(raw.created_at), updatedAt: iso(raw.updated_at), createdBy: String(raw.created_by), updatedBy: text(raw.updated_by),
    recipients: Array.isArray(raw.recipients) ? raw.recipients.map(String) : [],
  };
}

const firstSchedule = (result: unknown): StoredSchedule | null => {
  const row = rowsOf(result)[0];
  return row ? toSchedule(row) : null;
};

const DELIVERY = sql.raw(`id::text AS id, schedule_id::text AS schedule_id, schedule_version, occurrence_key, recipient_user_id, status, reason, export_id::text AS export_id, provider,
  provider_message_id, body_sha256, created_at, created_by`);

/** Repositório Postgres (papel dz23_app; a transação já vem com o escopo da empresa). */
export class PostgresReportScheduleRepository implements ReportScheduleRepository<DatabaseTransaction> {
  async insert(tx: DatabaseTransaction, row: StoredSchedule): Promise<boolean> {
    const library = row.source.kind === 'biblioteca' ? row.source.reportKey : null;
    const definition = row.source.kind === 'personalizado' ? row.source : null;
    const inserted = await tx.execute(sql`
      INSERT INTO public.report_schedules (id, tenant_id, company_id, owner_id, name, source_kind, report_key, definition_id, definition_version, filters, format, frequency,
        weekday, month_day, local_time, time_zone, status, version, idempotency_key, request_fingerprint, created_at, updated_at, created_by)
      VALUES (${row.id}::uuid, ${row.tenantId}, ${row.companyId}, ${row.ownerId}, ${row.name}, ${row.source.kind}, ${library}, ${definition?.definitionId ?? null}::uuid,
        ${definition?.definitionVersion ?? null}, ${JSON.stringify(row.filters)}::jsonb, ${row.format}, ${row.frequency}, ${row.weekday}, ${row.monthDay}, ${row.localTime}::time,
        ${row.timeZone}, ${row.status}, ${row.version}, ${row.idempotencyKey}, ${row.requestFingerprint}, ${row.createdAt}::timestamptz, ${row.updatedAt}::timestamptz, ${row.createdBy})
      ON CONFLICT ON CONSTRAINT report_schedules_idempotency_key DO NOTHING
      RETURNING id
    `);
    if (rowsOf(inserted).length !== 1) return false;
    await this.insertRecipients(tx, row, row.createdBy, row.createdAt);
    return true;
  }

  async findByKey(tx: DatabaseTransaction, scope: CompanyScope, ownerId: string, key: string): Promise<StoredSchedule | null> {
    return firstSchedule(await tx.execute(sql`
      SELECT ${SCHEDULE} FROM public.report_schedules AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.owner_id = ${ownerId} AND s.idempotency_key = ${key}
    `));
  }

  async get(tx: DatabaseTransaction, scope: CompanyScope, id: string): Promise<StoredSchedule | null> {
    return firstSchedule(await tx.execute(sql`
      SELECT ${SCHEDULE} FROM public.report_schedules AS s WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ${id}::uuid
    `));
  }

  async lock(tx: DatabaseTransaction, scope: CompanyScope, id: string): Promise<StoredSchedule | null> {
    // Trava primeiro e lê noutro comando: quem esperou a trava enxerga a versão e os destinatários que a outra transação gravou.
    await tx.execute(sql`
      SELECT 1 FROM public.report_schedules WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid FOR UPDATE
    `);
    return this.get(tx, scope, id);
  }

  async list(tx: DatabaseTransaction, scope: CompanyScope, filter: { visibleTo?: string; limit: number }): Promise<StoredSchedule[]> {
    const visible = filter.visibleTo === undefined ? sql`` : sql`
      AND (s.owner_id = ${filter.visibleTo} OR EXISTS (
        SELECT 1 FROM public.report_schedule_recipients AS mine
         WHERE mine.tenant_id = s.tenant_id AND mine.company_id = s.company_id AND mine.schedule_id = s.id AND mine.schedule_version = s.version AND mine.user_id = ${filter.visibleTo}))`;
    const result = await tx.execute(sql`
      SELECT ${SCHEDULE} FROM public.report_schedules AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} ${visible}
       ORDER BY s.created_at DESC, s.id DESC
       LIMIT ${filter.limit}
    `);
    return rowsOf(result).map(toSchedule);
  }

  async openByDefinition(tx: DatabaseTransaction, scope: CompanyScope, definitionId: string): Promise<StoredSchedule[]> {
    return rowsOf(await tx.execute(sql`
      SELECT ${SCHEDULE} FROM public.report_schedules AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.definition_id = ${definitionId}::uuid AND s.status <> 'encerrado'
       ORDER BY s.created_at, s.id
    `)).map(toSchedule);
  }

  async save(tx: DatabaseTransaction, row: StoredSchedule, previousVersion: number): Promise<void> {
    const definitionVersion = row.source.kind === 'personalizado' ? row.source.definitionVersion : null;
    const saved = await tx.execute(sql`
      UPDATE public.report_schedules
         SET name = ${row.name}, definition_version = ${definitionVersion}, filters = ${JSON.stringify(row.filters)}::jsonb, format = ${row.format}, frequency = ${row.frequency},
             weekday = ${row.weekday}, month_day = ${row.monthDay}, local_time = ${row.localTime}::time, time_zone = ${row.timeZone}, status = ${row.status},
             authorization_hash = ${row.authorizationHash}, authorized_by = ${row.authorizedBy}, authorized_at = ${row.authorizedAt}::timestamptz,
             suspended_reason = ${row.suspendedReason}, version = ${row.version}, next_occurrence_at = ${row.nextOccurrenceAt}::timestamptz,
             updated_at = ${row.updatedAt}::timestamptz, updated_by = ${row.updatedBy}
       WHERE tenant_id = ${row.tenantId} AND company_id = ${row.companyId} AND id = ${row.id}::uuid AND version = ${previousVersion}
      RETURNING id
    `);
    if (rowsOf(saved).length !== 1) throw new Error('REPORT_SCHEDULE_ROW_NOT_LOCKED');
    if (row.version !== previousVersion) await this.insertRecipients(tx, row, row.updatedBy ?? row.createdBy, row.updatedAt);
  }

  async addEvent(tx: DatabaseTransaction, scope: CompanyScope, event: StoredScheduleEvent): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.report_schedule_events (id, tenant_id, company_id, schedule_id, kind, actor_id, schedule_version, preview_hash, reason, created_at, created_by)
      VALUES (${event.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${event.scheduleId}::uuid, ${event.kind}, ${event.actorId}, ${event.scheduleVersion}, ${event.previewHash},
        ${event.reason}, ${event.createdAt}::timestamptz, ${event.actorId})
    `);
  }

  async members(tx: DatabaseTransaction, scope: CompanyScope, userIds: readonly string[]): Promise<Map<string, ScheduleMember>> {
    // O mesmo critério de vínculo da exportação (D2): vínculo ativo com a empresa, ou dono/administrador ativo do inquilino. O
    // contato vem da função `lookup_user_by_id` (a tabela de usuários não é legível pelo dz23_app).
    const result = await tx.execute(sql`
      SELECT asked.user_id, person.name, person.email, person.status
        FROM pg_catalog.unnest(${textArray(userIds)}) AS asked(user_id)
        LEFT JOIN LATERAL public.lookup_user_by_id(asked.user_id) AS person ON true
       WHERE EXISTS (SELECT 1 FROM public.company_memberships AS cm
                      WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.user_id = asked.user_id AND cm.status = 'active')
          OR EXISTS (SELECT 1 FROM public.tenant_memberships AS tm
                      WHERE tm.tenant_id = ${scope.tenantId} AND tm.user_id = asked.user_id AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin'))
    `);
    return new Map(rowsOf(result).map((row) => [String(row.user_id), { name: text(row.name), email: text(row.email), userActive: row.status === 'active' }]));
  }

  async due(tx: DatabaseTransaction, scope: CompanyScope, now: Date, limit: number): Promise<StoredSchedule[]> {
    const result = await tx.execute(sql`
      SELECT ${SCHEDULE} FROM public.report_schedules AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.status = 'ativo' AND s.next_occurrence_at <= ${now.toISOString()}::timestamptz
       ORDER BY s.next_occurrence_at, s.id
       LIMIT ${limit}
    `);
    return rowsOf(result).map(toSchedule);
  }

  async reserve(tx: DatabaseTransaction, scope: CompanyScope, row: StoredReservation): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.report_delivery_reservations (id, tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, export_id, created_at, created_by)
      SELECT ${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.scheduleId}::uuid, ${row.scheduleVersion}::integer, ${row.occurrenceKey}, ${row.recipientUserId}, ${row.exportId}::uuid,
             ${row.createdAt}::timestamptz, ${row.createdBy}
       WHERE NOT EXISTS (SELECT 1 FROM public.report_delivery_reservations AS other
                          WHERE other.tenant_id = ${scope.tenantId} AND other.company_id = ${scope.companyId} AND other.schedule_id = ${row.scheduleId}::uuid
                            AND other.occurrence_key = ${row.occurrenceKey} AND other.recipient_user_id = ${row.recipientUserId})
         AND NOT EXISTS (SELECT 1 FROM public.report_deliveries AS done
                          WHERE done.tenant_id = ${scope.tenantId} AND done.company_id = ${scope.companyId} AND done.schedule_id = ${row.scheduleId}::uuid
                            AND done.occurrence_key = ${row.occurrenceKey} AND done.recipient_user_id = ${row.recipientUserId})
      ON CONFLICT ON CONSTRAINT report_delivery_reservations_once_key DO NOTHING
      RETURNING id
    `);
    return rowsOf(result).length === 1;
  }

  async insertDelivery(tx: DatabaseTransaction, scope: CompanyScope, row: StoredDelivery): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.report_deliveries (id, tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, status, reason, export_id, provider,
        provider_message_id, body_sha256, created_at, created_by)
      SELECT ${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.scheduleId}::uuid, ${row.scheduleVersion}::integer, ${row.occurrenceKey}, ${row.recipientUserId}, ${row.status},
             ${row.reason}, ${row.exportId}::uuid, ${row.provider}, ${row.providerMessageId}, ${row.bodySha256}, ${row.createdAt}::timestamptz, ${row.createdBy}
       WHERE NOT EXISTS (SELECT 1 FROM public.report_delivery_reservations AS other
                          WHERE other.tenant_id = ${scope.tenantId} AND other.company_id = ${scope.companyId} AND other.schedule_id = ${row.scheduleId}::uuid
                            AND other.occurrence_key = ${row.occurrenceKey} AND other.recipient_user_id = ${row.recipientUserId} AND other.id <> ${row.id}::uuid)
      ON CONFLICT ON CONSTRAINT report_deliveries_once_key DO NOTHING
      RETURNING id
    `);
    return rowsOf(result).length === 1;
  }

  async handled(tx: DatabaseTransaction, scope: CompanyScope, scheduleId: string, occurrenceKey: string): Promise<Set<string>> {
    const result = await tx.execute(sql`
      SELECT recipient_user_id FROM public.report_delivery_reservations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND schedule_id = ${scheduleId}::uuid AND occurrence_key = ${occurrenceKey}
      UNION
      SELECT recipient_user_id FROM public.report_deliveries
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND schedule_id = ${scheduleId}::uuid AND occurrence_key = ${occurrenceKey}
    `);
    return new Set(rowsOf(result).map((row) => String(row.recipient_user_id)));
  }

  async orphans(tx: DatabaseTransaction, scope: CompanyScope, before: Date, limit: number): Promise<StoredReservation[]> {
    const result = await tx.execute(sql`
      SELECT r.id::text AS id, r.schedule_id::text AS schedule_id, r.schedule_version, r.occurrence_key, r.recipient_user_id, r.export_id::text AS export_id, r.created_at, r.created_by
        FROM public.report_delivery_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.created_at < ${before.toISOString()}::timestamptz
         AND NOT EXISTS (SELECT 1 FROM public.report_deliveries AS d
                          WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.schedule_id = r.schedule_id
                            AND d.occurrence_key = r.occurrence_key AND d.recipient_user_id = r.recipient_user_id)
       ORDER BY r.created_at, r.id
       LIMIT ${limit}
    `);
    return rowsOf(result).map((row) => ({
      id: String(row.id), scheduleId: String(row.schedule_id), scheduleVersion: Number(row.schedule_version), occurrenceKey: String(row.occurrence_key),
      recipientUserId: String(row.recipient_user_id), exportId: text(row.export_id), createdAt: iso(row.created_at), createdBy: String(row.created_by),
    }));
  }

  async deliveries(tx: DatabaseTransaction, scope: CompanyScope, scheduleId: string, filter: { recipient?: string; limit: number; offset: number }): Promise<{ items: StoredDelivery[]; total: number }> {
    const where = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND schedule_id = ${scheduleId}::uuid
      ${filter.recipient === undefined ? sql`` : sql`AND recipient_user_id = ${filter.recipient}`}`;
    const counted = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS total FROM public.report_deliveries WHERE ${where}`);
    const result = await tx.execute(sql`
      SELECT ${DELIVERY} FROM public.report_deliveries WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    return {
      total: Number(rowsOf(counted)[0]?.total ?? 0),
      items: rowsOf(result).map((row) => ({
        id: String(row.id), scheduleId: String(row.schedule_id), scheduleVersion: Number(row.schedule_version), occurrenceKey: String(row.occurrence_key),
        recipientUserId: String(row.recipient_user_id), status: String(row.status) as DeliveryStatus, reason: text(row.reason), exportId: text(row.export_id), provider: text(row.provider),
        providerMessageId: text(row.provider_message_id), bodySha256: text(row.body_sha256), createdAt: iso(row.created_at), createdBy: String(row.created_by),
      })),
    };
  }

  private async insertRecipients(tx: DatabaseTransaction, row: StoredSchedule, actor: string, at: string): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.report_schedule_recipients (tenant_id, company_id, schedule_id, schedule_version, user_id, created_at, created_by)
      SELECT ${row.tenantId}, ${row.companyId}, ${row.id}::uuid, ${row.version}::integer, asked.user_id, ${at}::timestamptz, ${actor}
        FROM pg_catalog.unnest(${textArray(row.recipients)}) AS asked(user_id)
    `);
  }
}

/** Postgres: transação da empresa (`withTenantScope`) e trilha gravada nela. */
export function postgresReportScheduleBackend(database: Pick<DatabaseService, 'withTenantScope'>): ReportScheduleBackend<DatabaseTransaction> {
  return {
    repository: new PostgresReportScheduleRepository(),
    transaction: (scope, work) => database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, work),
    recordAudit: (sink, request, event, tx) => recordAuditInForeignTransaction(sink, request, event, tx),
  };
}
