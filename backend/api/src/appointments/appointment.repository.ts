/**
 * F5-E2: repositório da agenda tipada. Postgres com `dz23_app` no escopo da empresa (`withTenantScope`, RLS por
 * `dz23.tenant_id`/`dz23.company_id`); toda função recebe a transação de quem chama e NUNCA abre conexão própria
 * (`f5-sem-segunda-conexao.test.ts`). Em memória: `in-memory-appointment.repository.ts`.
 *
 * - O conflito de horário é decidido pelo banco: `appointments_professional_no_overlap` (EXCLUDE USING gist, intervalo
 *   `[início, fim)`, só `agendado`/`confirmado`). `findBlockingOverlap` só existe para a mensagem com o horário.
 * - Travas (ADR-0007 §2.9): o agendamento é o documento de origem (T1) de quem o remarca ou muda de estado —
 *   `findAppointment(..., lock = true)` faz `SELECT … FOR UPDATE`. A E3 trava a OS (T1 dela) e grava o agendamento depois,
 *   como inserção própria, sem tocar estoque.
 * - Leituras com `ORDER BY` total (último critério = `id`).
 */
import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../companies/business-time-zone.js';

import type { PartyRole } from '../parties/parties.types.js';
import type { ReachableParty } from '../parties/party-reach.js';
import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { AppointmentScope, AppointmentStatus, AppointmentType, WorkingInterval } from './appointment.types.js';

export interface AppointmentRow {
  id: string;
  professionalMemberId: string;
  customerPartyId: string | null;
  serviceOrderId: string | null;
  businessUnitId: string | null;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatus;
  type: AppointmentType;
  title: string;
  notes: string | null;
  outsideWorkingHours: boolean;
  version: number;
  legacyRecordId: string | null;
  /** Correção O8 (P-E6-b): oportunidade do funil (FK composta); gravada uma vez por `linkOpportunity`. */
  crmOpportunityId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

/**
 * Quem pode ver: `ownerId` = "só os seus" (o profissional); `unitIds` = unidades da sessão (`null` = todas, só o dono; com
 * lista, o agendamento sem unidade OU de uma das unidades; `[]` = só o agendamento sem unidade — FIX-F5-O2).
 */
export interface AppointmentVisibility {
  ownerId: string | null;
  unitIds: readonly string[] | null;
}

export type AppointmentRequestOperation = 'create' | 'reschedule' | 'status' | 'time_off' | 'opportunity';

/** Chave de repetição: agendamento (`create`/`reschedule`/`status`) OU folga (`time_off`, FIX-F5-O2) — nunca os dois. */
export interface AppointmentRequestRow {
  keyHash: string;
  operation: AppointmentRequestOperation;
  fingerprint: string;
  appointmentId: string | null;
  timeOffId: string | null;
  actorId: string;
  createdAt: string;
}

/**
 * O que a atualização grava (FIX-F5-O2: tipo restrito — título, observação, cliente, unidade e profissional NÃO mudam por
 * aqui; quem passa a linha inteira não pode achar que eles foram gravados).
 */
export type AppointmentUpdate = Pick<AppointmentRow, 'id' | 'startsAt' | 'endsAt' | 'status' | 'outsideWorkingHours' | 'version' | 'updatedAt' | 'updatedBy'>;

export interface BusyRow {
  id: string;
  startsAt: string;
  endsAt: string;
}

export interface WorkingHoursRow {
  timeZone: string;
  intervals: WorkingInterval[];
}

export interface TimeOffRow {
  id: string;
  professionalMemberId: string;
  startsAt: string;
  endsAt: string;
  reason: string | null;
  createdAt: string;
  createdBy: string;
}

export interface AppointmentListFilter {
  from: string;
  to: string;
  professionalMemberId?: string;
  status?: readonly AppointmentStatus[];
}

export interface AppointmentRepository<Tx> {
  /**
   * FIX-O19D (T-O18-01): põe em fila, na transação, as chamadas com a MESMA chave de repetição (inquilino + empresa + hash da
   * chave), antes de qualquer leitura ou gravação — a segunda espera a primeira confirmar e cai no replay, em vez de disputar o
   * horário pela exclusão (impasse em laço). Trava transacional: sai sozinha no COMMIT/ROLLBACK. Só o `create` (transação
   * própria) chama; `createWithin` (OS, na transação de quem chama) não.
   */
  lockRequestKey(tx: Tx, scope: AppointmentScope, keyHash: string): Promise<void>;
  findRequest(tx: Tx, scope: AppointmentScope, keyHash: string): Promise<AppointmentRequestRow | null>;
  /** A chave repetida estoura `appointment_requests_key_key` (o serviço refaz e cai no replay). */
  insertRequest(tx: Tx, scope: AppointmentScope, row: AppointmentRequestRow): Promise<void>;
  /** Pessoa ativa da empresa (vínculo ativo, ou dono/administrador ativo do inquilino) — a mesma regra das OS (FIX-F5-O1). */
  professionalIsMember(tx: Tx, scope: AppointmentScope, memberId: string): Promise<boolean>;
  findCustomer(tx: Tx, scope: AppointmentScope, partyId: string): Promise<ReachableParty | null>;
  businessUnitExists(tx: Tx, scope: AppointmentScope, unitId: string): Promise<boolean>;
  /** OS da empresa; com `ownerId`, só a OS em que a pessoa é o técnico OU o vendedor (o "só os seus" da E1). */
  serviceOrderVisible(tx: Tx, scope: AppointmentScope, orderId: string, ownerId: string | null): Promise<boolean>;
  /** FIX-O10C (1B-B-03): o estado da OS ligada ao agendamento (`null` = não existe nesta empresa). Sem trava. */
  serviceOrderStatus(tx: Tx, scope: AppointmentScope, orderId: string): Promise<string | null>;
  companyTimeZone(tx: Tx, scope: AppointmentScope): Promise<string>;
  insertAppointment(tx: Tx, scope: AppointmentScope, row: AppointmentRow): Promise<void>;
  findAppointment(tx: Tx, scope: AppointmentScope, id: string, visibility: AppointmentVisibility, lock: boolean): Promise<AppointmentRow | null>;
  /** Grava se a versão no banco ainda é `expectedVersion`; `false` = outra pessoa mudou. Só os campos de `AppointmentUpdate`. */
  updateAppointment(tx: Tx, scope: AppointmentScope, row: AppointmentUpdate, expectedVersion: number): Promise<boolean>;
  /** `ORDER BY starts_at, professional_member_id, id`. */
  listAppointments(tx: Tx, scope: AppointmentScope, filter: AppointmentListFilter, visibility: AppointmentVisibility): Promise<AppointmentRow[]>;
  /** O primeiro agendamento ativo do profissional que sobrepõe `[startsAt, endsAt)` (sem `excludeId`). */
  findBlockingOverlap(tx: Tx, scope: AppointmentScope, professionalMemberId: string, startsAt: string, endsAt: string, excludeId: string | null): Promise<BusyRow | null>;
  /** Agendamentos ativos do profissional que tocam `[from, to)`, por início. */
  listBusy(tx: Tx, scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<BusyRow[]>;
  getWorkingHours(tx: Tx, scope: AppointmentScope, professionalMemberId: string): Promise<WorkingHoursRow | null>;
  /** Troca o expediente inteiro do profissional; outra troca ao mesmo tempo → 23P01 (o serviço devolve 409). */
  replaceWorkingHours(tx: Tx, scope: AppointmentScope, professionalMemberId: string, hours: WorkingHoursRow, actorId: string, at: string): Promise<void>;
  listTimeOff(tx: Tx, scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<TimeOffRow[]>;
  insertTimeOff(tx: Tx, scope: AppointmentScope, row: TimeOffRow): Promise<void>;
  /** `lock` = `FOR UPDATE` (remover); a repetição da folga lê sem travar. */
  findTimeOff(tx: Tx, scope: AppointmentScope, id: string, ownerId: string | null, lock?: boolean): Promise<TimeOffRow | null>;
  deleteTimeOff(tx: Tx, scope: AppointmentScope, id: string): Promise<boolean>;
  /**
   * Correção O8 (P-E6-a): a equipe para a agenda — as pessoas ativas da empresa (a mesma regra de `professionalIsMember` e dos
   * técnicos da OS), só id e nome (nunca e-mail). `unitIds`: `null` = todas (só o dono); com lista, quem não tem unidade OU tem
   * vínculo ativo numa delas; `[]` = só quem não tem unidade. Ordem `name NULLS LAST, id` (o serviço ordena pelo nome exibido).
   */
  listProfessionals(tx: Tx, scope: AppointmentScope, unitIds: readonly string[] | null): Promise<Array<{ id: string; name: string | null }>>;
  /** Correção O8 (P-E6-b): oportunidade do funil desta empresa, não apagada. */
  opportunityExists(tx: Tx, scope: AppointmentScope, opportunityId: string): Promise<boolean>;
  /** Grava o vínculo se a versão ainda é `expectedVersion` e não havia vínculo; `false` = outra pessoa mudou. */
  linkOpportunity(tx: Tx, scope: AppointmentScope, row: Pick<AppointmentRow, 'id' | 'crmOpportunityId' | 'version' | 'updatedAt' | 'updatedBy'>, expectedVersion: number): Promise<boolean>;
}

export interface AppointmentBackend<Tx> {
  readonly repository: AppointmentRepository<Tx>;
  transaction<T>(scope: AppointmentScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function postgresAppointmentBackend(database: DatabaseService): AppointmentBackend<DatabaseTransaction> {
  return {
    repository: new PostgresAppointmentRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type DbRow = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const scoped = (alias: string, scope: AppointmentScope) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
const BLOCKING = sql`ARRAY['agendado'::text, 'confirmado'::text]`;

async function rows(tx: DatabaseTransaction, query: SQL): Promise<DbRow[]> {
  const result = await tx.execute(query);
  return result.rows as DbRow[];
}

async function run(tx: DatabaseTransaction, query: SQL): Promise<number> {
  const result = await tx.execute(query);
  return result.rowCount ?? 0;
}

function integer(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? ''));
  if (!Number.isSafeInteger(parsed)) throw new RangeError('APPOINTMENT_INTEGER_OUT_OF_RANGE');
  return parsed;
}

const text = (value: unknown): string => String(value ?? '');
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

/** Lista de UUID (já conferidos) como ARRAY do Postgres; nunca dado sem conferência. */
function uuidArray(values: readonly string[]): SQL {
  if (values.some((value) => !UUID.test(value))) throw new RangeError('APPOINTMENT_UUID_INVALID');
  return sql`${`{${values.join(',')}}`}::uuid[]`;
}

function textArray(values: readonly string[]): SQL {
  if (values.some((value) => !/^[a-z_]{1,40}$/u.test(value))) throw new RangeError('APPOINTMENT_TEXT_ARRAY_INVALID');
  return sql`${`{${values.join(',')}}`}::text[]`;
}

const APPOINTMENT_COLUMNS = sql`a.id::text AS id, a.professional_member_id, a.customer_party_id::text AS customer_party_id,
  a.service_order_id::text AS service_order_id, a.business_unit_id::text AS business_unit_id, ${iso('a.starts_at')} AS starts_at,
  ${iso('a.ends_at')} AS ends_at, a.status, a.type, a.title, a.notes, a.outside_working_hours, a.version,
  a.legacy_record_id::text AS legacy_record_id, a.crm_opportunity_id::text AS crm_opportunity_id, ${iso('a.created_at')} AS created_at,
  ${iso('a.updated_at')} AS updated_at, a.created_by, a.updated_by`;

function appointmentFrom(row: DbRow): AppointmentRow {
  return {
    id: text(row.id), professionalMemberId: text(row.professional_member_id), customerPartyId: textOrNull(row.customer_party_id),
    serviceOrderId: textOrNull(row.service_order_id), businessUnitId: textOrNull(row.business_unit_id), startsAt: text(row.starts_at),
    endsAt: text(row.ends_at), status: text(row.status) as AppointmentStatus, type: text(row.type) as AppointmentType, title: text(row.title),
    notes: textOrNull(row.notes), outsideWorkingHours: row.outside_working_hours === true, version: integer(row.version),
    legacyRecordId: textOrNull(row.legacy_record_id), crmOpportunityId: textOrNull(row.crm_opportunity_id), createdAt: text(row.created_at), updatedAt: text(row.updated_at),
    createdBy: text(row.created_by), updatedBy: textOrNull(row.updated_by),
  };
}

function visibilitySql(visibility: AppointmentVisibility): SQL {
  const parts: SQL[] = [];
  if (visibility.ownerId !== null) parts.push(sql`a.professional_member_id = ${visibility.ownerId}`);
  if (visibility.unitIds !== null) {
    const ids = visibility.unitIds.filter((value) => UUID.test(value));
    parts.push(ids.length === 0 ? sql`a.business_unit_id IS NULL` : sql`(a.business_unit_id IS NULL OR a.business_unit_id = ANY (${uuidArray(ids)}))`);
  }
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` AND `);
}

function busyFrom(row: DbRow): BusyRow {
  return { id: text(row.id), startsAt: text(row.starts_at), endsAt: text(row.ends_at) };
}

function timeOffFrom(row: DbRow): TimeOffRow {
  return {
    id: text(row.id), professionalMemberId: text(row.professional_member_id), startsAt: text(row.starts_at), endsAt: text(row.ends_at),
    reason: textOrNull(row.reason), createdAt: text(row.created_at), createdBy: text(row.created_by),
  };
}

const TIME_OFF_COLUMNS = sql`t.id::text AS id, t.professional_member_id, ${iso('t.starts_at')} AS starts_at, ${iso('t.ends_at')} AS ends_at, t.reason,
  ${iso('t.created_at')} AS created_at, t.created_by`;

export class PostgresAppointmentRepository implements AppointmentRepository<DatabaseTransaction> {
  async lockRequestKey(tx: DatabaseTransaction, scope: AppointmentScope, keyHash: string): Promise<void> {
    // Só o hash da chave entra (nunca a chave crua); o prefixo separa esta fila das outras travas do sistema.
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:appointment_request:${scope.tenantId}:${scope.companyId}:${keyHash}`}, 0))`);
  }

  async findRequest(tx: DatabaseTransaction, scope: AppointmentScope, keyHash: string): Promise<AppointmentRequestRow | null> {
    const [row] = await rows(tx, sql`
      SELECT r.key_hash, r.operation, r.fingerprint, r.appointment_id::text AS appointment_id, r.time_off_id::text AS time_off_id, r.actor_id,
             ${iso('r.created_at')} AS created_at
        FROM public.appointment_requests AS r WHERE ${scoped('r', scope)} AND r.key_hash = ${keyHash}`);
    return row ? {
      keyHash: text(row.key_hash), operation: text(row.operation) as AppointmentRequestOperation, fingerprint: text(row.fingerprint),
      appointmentId: textOrNull(row.appointment_id), timeOffId: textOrNull(row.time_off_id), actorId: text(row.actor_id), createdAt: text(row.created_at),
    } : null;
  }

  async insertRequest(tx: DatabaseTransaction, scope: AppointmentScope, row: AppointmentRequestRow): Promise<void> {
    await run(tx, sql`
      INSERT INTO public.appointment_requests (tenant_id, company_id, key_hash, operation, fingerprint, appointment_id, time_off_id, actor_id, created_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.keyHash}, ${row.operation}, ${row.fingerprint}, ${row.appointmentId}::uuid, ${row.timeOffId}::uuid,
        ${row.actorId}, ${row.createdAt}::timestamptz)`);
  }

  async professionalIsMember(tx: DatabaseTransaction, scope: AppointmentScope, memberId: string): Promise<boolean> {
    return (await rows(tx, sql`
      SELECT cm.user_id FROM public.company_memberships AS cm
       WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.status = 'active' AND cm.user_id = ${memberId}
      UNION
      SELECT tm.user_id FROM public.tenant_memberships AS tm
       WHERE tm.tenant_id = ${scope.tenantId} AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin') AND tm.user_id = ${memberId}
      ORDER BY 1`)).length > 0;
  }

  async findCustomer(tx: DatabaseTransaction, scope: AppointmentScope, partyId: string): Promise<ReachableParty | null> {
    if (!UUID.test(partyId)) return null;
    const [party] = await rows(tx, sql`
      SELECT p.id::text AS id, p.owner_id AS "ownerId", p.roles FROM public.parties AS p WHERE ${scoped('p', scope)} AND p.id = ${partyId}::uuid AND p.deleted_at IS NULL`);
    return party ? { id: String(party.id), ownerId: String(party.ownerId), roles: party.roles as PartyRole[] } : null;
  }

  async businessUnitExists(tx: DatabaseTransaction, scope: AppointmentScope, unitId: string): Promise<boolean> {
    if (!UUID.test(unitId)) return false;
    return (await rows(tx, sql`SELECT 1 AS found FROM public.business_units AS b WHERE ${scoped('b', scope)} AND b.id = ${unitId}::uuid`)).length === 1;
  }

  async serviceOrderVisible(tx: DatabaseTransaction, scope: AppointmentScope, orderId: string, ownerId: string | null): Promise<boolean> {
    if (!UUID.test(orderId)) return false;
    const owner = ownerId === null ? sql`true` : sql`(o.technician_member_id = ${ownerId} OR o.vendor_member_id = ${ownerId})`;
    return (await rows(tx, sql`
      SELECT 1 AS found FROM public.service_orders AS o WHERE ${scoped('o', scope)} AND o.id = ${orderId}::uuid AND ${owner}`)).length === 1;
  }

  async serviceOrderStatus(tx: DatabaseTransaction, scope: AppointmentScope, orderId: string): Promise<string | null> {
    if (!UUID.test(orderId)) return null;
    const [row] = await rows(tx, sql`SELECT o.status FROM public.service_orders AS o WHERE ${scoped('o', scope)} AND o.id = ${orderId}::uuid`);
    return row ? text(row.status) : null;
  }

  async companyTimeZone(tx: DatabaseTransaction, scope: AppointmentScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async insertAppointment(tx: DatabaseTransaction, scope: AppointmentScope, row: AppointmentRow): Promise<void> {
    await run(tx, sql`
      INSERT INTO public.appointments (id, tenant_id, company_id, professional_member_id, customer_party_id, service_order_id, business_unit_id,
        starts_at, ends_at, status, type, title, notes, outside_working_hours, version, legacy_record_id, crm_opportunity_id, created_at, updated_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.professionalMemberId}, ${row.customerPartyId}::uuid, ${row.serviceOrderId}::uuid,
        ${row.businessUnitId}::uuid, ${row.startsAt}::timestamptz, ${row.endsAt}::timestamptz, ${row.status}, ${row.type}, ${row.title}, ${row.notes},
        ${row.outsideWorkingHours}, ${row.version}, ${row.legacyRecordId}::uuid, ${row.crmOpportunityId}::uuid, ${row.createdAt}::timestamptz, ${row.updatedAt}::timestamptz,
        ${row.createdBy}, ${row.updatedBy})`);
  }

  async findAppointment(tx: DatabaseTransaction, scope: AppointmentScope, id: string, visibility: AppointmentVisibility, lock: boolean): Promise<AppointmentRow | null> {
    if (!UUID.test(id)) return null;
    const [row] = await rows(tx, sql`
      SELECT ${APPOINTMENT_COLUMNS} FROM public.appointments AS a
       WHERE ${scoped('a', scope)} AND a.id = ${id}::uuid AND ${visibilitySql(visibility)}
       ${lock ? sql`FOR UPDATE` : sql``}`);
    return row ? appointmentFrom(row) : null;
  }

  async updateAppointment(tx: DatabaseTransaction, scope: AppointmentScope, row: AppointmentUpdate, expectedVersion: number): Promise<boolean> {
    return (await run(tx, sql`
      UPDATE public.appointments AS a
         SET starts_at = ${row.startsAt}::timestamptz, ends_at = ${row.endsAt}::timestamptz, status = ${row.status},
             outside_working_hours = ${row.outsideWorkingHours}, version = ${row.version}, updated_at = ${row.updatedAt}::timestamptz, updated_by = ${row.updatedBy}
       WHERE ${scoped('a', scope)} AND a.id = ${row.id}::uuid AND a.version = ${expectedVersion}`)) === 1;
  }

  async listAppointments(tx: DatabaseTransaction, scope: AppointmentScope, filter: AppointmentListFilter, visibility: AppointmentVisibility): Promise<AppointmentRow[]> {
    const professional = filter.professionalMemberId === undefined ? sql`true` : sql`a.professional_member_id = ${filter.professionalMemberId}`;
    const status = filter.status === undefined || filter.status.length === 0 ? sql`true` : sql`a.status = ANY (${textArray(filter.status)})`;
    return (await rows(tx, sql`
      SELECT ${APPOINTMENT_COLUMNS} FROM public.appointments AS a
       WHERE ${scoped('a', scope)} AND a.starts_at < ${filter.to}::timestamptz AND a.ends_at > ${filter.from}::timestamptz
         AND ${professional} AND ${status} AND ${visibilitySql(visibility)}
       ORDER BY a.starts_at, a.professional_member_id, a.id
       LIMIT 5000`)).map(appointmentFrom);
  }

  async findBlockingOverlap(tx: DatabaseTransaction, scope: AppointmentScope, professionalMemberId: string, startsAt: string, endsAt: string, excludeId: string | null): Promise<BusyRow | null> {
    const exclude = excludeId !== null && UUID.test(excludeId) ? sql`a.id <> ${excludeId}::uuid` : sql`true`;
    const [row] = await rows(tx, sql`
      SELECT a.id::text AS id, ${iso('a.starts_at')} AS starts_at, ${iso('a.ends_at')} AS ends_at FROM public.appointments AS a
       WHERE ${scoped('a', scope)} AND a.professional_member_id = ${professionalMemberId} AND a.status = ANY (${BLOCKING})
         AND pg_catalog.tstzrange(a.starts_at, a.ends_at, '[)') OPERATOR(pg_catalog.&&) pg_catalog.tstzrange(${startsAt}::timestamptz, ${endsAt}::timestamptz, '[)')
         AND ${exclude}
       ORDER BY a.starts_at, a.id
       LIMIT 1`);
    return row ? busyFrom(row) : null;
  }

  async listBusy(tx: DatabaseTransaction, scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<BusyRow[]> {
    return (await rows(tx, sql`
      SELECT a.id::text AS id, ${iso('a.starts_at')} AS starts_at, ${iso('a.ends_at')} AS ends_at FROM public.appointments AS a
       WHERE ${scoped('a', scope)} AND a.professional_member_id = ${professionalMemberId} AND a.status = ANY (${BLOCKING})
         AND a.starts_at < ${to}::timestamptz AND a.ends_at > ${from}::timestamptz
       ORDER BY a.starts_at, a.id`)).map(busyFrom);
  }

  async getWorkingHours(tx: DatabaseTransaction, scope: AppointmentScope, professionalMemberId: string): Promise<WorkingHoursRow | null> {
    const found = await rows(tx, sql`
      SELECT h.weekday, h.start_minute, h.end_minute, h.time_zone FROM public.professional_working_hours AS h
       WHERE ${scoped('h', scope)} AND h.professional_member_id = ${professionalMemberId}
       ORDER BY h.weekday, h.start_minute, h.id`);
    if (found.length === 0) return null;
    return {
      timeZone: text(found[0]!.time_zone),
      intervals: found.map((row) => ({ weekday: integer(row.weekday), startMinute: integer(row.start_minute), endMinute: integer(row.end_minute) })),
    };
  }

  async replaceWorkingHours(tx: DatabaseTransaction, scope: AppointmentScope, professionalMemberId: string, hours: WorkingHoursRow, actorId: string, at: string): Promise<void> {
    // Trava as linhas atuais do profissional (quem troca junto espera); depois apaga e grava o expediente novo inteiro.
    await rows(tx, sql`
      SELECT h.id FROM public.professional_working_hours AS h
       WHERE ${scoped('h', scope)} AND h.professional_member_id = ${professionalMemberId}
       ORDER BY h.id FOR UPDATE`);
    await run(tx, sql`DELETE FROM public.professional_working_hours AS h WHERE ${scoped('h', scope)} AND h.professional_member_id = ${professionalMemberId}`);
    for (const interval of hours.intervals) {
      await run(tx, sql`
        INSERT INTO public.professional_working_hours (tenant_id, company_id, professional_member_id, weekday, start_minute, end_minute, time_zone,
          created_at, updated_at, created_by, updated_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${professionalMemberId}, ${interval.weekday}, ${interval.startMinute}, ${interval.endMinute},
          ${hours.timeZone}, ${at}::timestamptz, ${at}::timestamptz, ${actorId}, ${actorId})`);
    }
  }

  async listTimeOff(tx: DatabaseTransaction, scope: AppointmentScope, professionalMemberId: string, from: string, to: string): Promise<TimeOffRow[]> {
    return (await rows(tx, sql`
      SELECT ${TIME_OFF_COLUMNS} FROM public.professional_time_off AS t
       WHERE ${scoped('t', scope)} AND t.professional_member_id = ${professionalMemberId}
         AND t.starts_at < ${to}::timestamptz AND t.ends_at > ${from}::timestamptz
       ORDER BY t.starts_at, t.id`)).map(timeOffFrom);
  }

  async insertTimeOff(tx: DatabaseTransaction, scope: AppointmentScope, row: TimeOffRow): Promise<void> {
    await run(tx, sql`
      INSERT INTO public.professional_time_off (id, tenant_id, company_id, professional_member_id, starts_at, ends_at, reason, created_at, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.professionalMemberId}, ${row.startsAt}::timestamptz, ${row.endsAt}::timestamptz,
        ${row.reason}, ${row.createdAt}::timestamptz, ${row.createdBy})`);
  }

  async findTimeOff(tx: DatabaseTransaction, scope: AppointmentScope, id: string, ownerId: string | null, lock = true): Promise<TimeOffRow | null> {
    if (!UUID.test(id)) return null;
    const owner = ownerId === null ? sql`true` : sql`t.professional_member_id = ${ownerId}`;
    const [row] = await rows(tx, sql`
      SELECT ${TIME_OFF_COLUMNS} FROM public.professional_time_off AS t WHERE ${scoped('t', scope)} AND t.id = ${id}::uuid AND ${owner}
       ${lock ? sql`FOR UPDATE` : sql``}`);
    return row ? timeOffFrom(row) : null;
  }

  async deleteTimeOff(tx: DatabaseTransaction, scope: AppointmentScope, id: string): Promise<boolean> {
    return (await run(tx, sql`DELETE FROM public.professional_time_off AS t WHERE ${scoped('t', scope)} AND t.id = ${id}::uuid`)) === 1;
  }

  async listProfessionals(tx: DatabaseTransaction, scope: AppointmentScope, unitIds: readonly string[] | null): Promise<Array<{ id: string; name: string | null }>> {
    // Unidade pelo vínculo ATIVO da pessoa (business_unit_memberships): sem vínculo = sem unidade (vale para a empresa toda).
    // Visível: sem vínculo ativo de unidade (a pessoa vale para a empresa toda) OU com vínculo ativo numa unidade da sessão
    // (pessoa de duas lojas aparece para quem vê uma delas). Só o dono (`null`) vê todos.
    const units = unitIds === null ? null : unitIds.filter((value) => UUID.test(value));
    const withoutUnit = sql`NOT EXISTS (
        SELECT 1 FROM public.business_unit_memberships AS bu
         WHERE bu.tenant_id = ${scope.tenantId} AND bu.company_id = ${scope.companyId} AND bu.user_id::text = m.user_id AND bu.status = 'ACTIVE')`;
    const inSessionUnit = units === null || units.length === 0 ? sql`false` : sql`EXISTS (
        SELECT 1 FROM public.business_unit_memberships AS bu
         WHERE bu.tenant_id = ${scope.tenantId} AND bu.company_id = ${scope.companyId} AND bu.user_id::text = m.user_id AND bu.status = 'ACTIVE'
           AND bu.business_unit_id = ANY (${uuidArray(units)}))`;
    const unitFilter = units === null ? sql`true` : sql`(${withoutUnit} OR ${inSessionUnit})`;
    return (await rows(tx, sql`
      SELECT m.user_id AS id, NULLIF(pg_catalog.btrim(u.name), '') AS name
        FROM (SELECT cm.user_id::text AS user_id FROM public.company_memberships AS cm
               WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.status = 'active'
              UNION
              SELECT tm.user_id::text AS user_id FROM public.tenant_memberships AS tm
               WHERE tm.tenant_id = ${scope.tenantId} AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin')) AS m
        CROSS JOIN LATERAL public.lookup_user_by_id(m.user_id) AS u
       WHERE u.status = 'active' AND ${unitFilter}
       ORDER BY name NULLS LAST, id`)).map((row) => ({ id: text(row.id), name: textOrNull(row.name) }));
  }

  async opportunityExists(tx: DatabaseTransaction, scope: AppointmentScope, opportunityId: string): Promise<boolean> {
    if (!UUID.test(opportunityId)) return false;
    return (await rows(tx, sql`
      SELECT 1 AS found FROM public.crm_opportunities AS o WHERE ${scoped('o', scope)} AND o.id = ${opportunityId}::uuid AND o.deleted_at IS NULL`)).length === 1;
  }

  async linkOpportunity(tx: DatabaseTransaction, scope: AppointmentScope, row: Pick<AppointmentRow, 'id' | 'crmOpportunityId' | 'version' | 'updatedAt' | 'updatedBy'>, expectedVersion: number): Promise<boolean> {
    return (await run(tx, sql`
      UPDATE public.appointments AS a
         SET crm_opportunity_id = ${row.crmOpportunityId}::uuid, version = ${row.version}, updated_at = ${row.updatedAt}::timestamptz, updated_by = ${row.updatedBy}
       WHERE ${scoped('a', scope)} AND a.id = ${row.id}::uuid AND a.version = ${expectedVersion} AND a.crm_opportunity_id IS NULL`)) === 1;
  }
}
