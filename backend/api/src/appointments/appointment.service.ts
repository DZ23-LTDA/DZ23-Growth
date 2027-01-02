/**
 * F5-E2: serviço da agenda tipada — criar (idempotente), remarcar (versão otimista), mudar o estado, ler, listar,
 * horários livres, expediente e folgas do profissional.
 *
 * Acesso (o perfil `calendar` já foi conferido na rota, ANTES do corpo): "só os seus" = agendamentos em que a pessoa é o
 * profissional (vendedor cria/vê/edita os seus; técnico vê/edita os seus); unidade de negócio da sessão (agendamento sem
 * unidade é da empresa inteira). Agendamento alheio, de outra empresa ou inexistente → o MESMO 404, sempre ANTES de
 * qualquer erro de versão, estado, idempotência ou conflito.
 *
 * Conflito: o banco recusa (23P01 em `appointments_professional_no_overlap`) → 409 APPOINTMENT_PROFESSIONAL_CONFLICT com o
 * horário que conflita. A conferência dentro da transação só antecipa a mensagem; numa corrida, quem perde recebe o
 * mesmo 409 (o horário que conflita é relido numa transação NOVA, depois do ROLLBACK — nunca com a outra aberta).
 * Uma conexão por operação: tudo de uma operação acontece na mesma transação (`withTenantScope`).
 */
import { createHash, randomUUID } from 'node:crypto';

import { DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone, localTimeOf } from '../../../shared/src/business-date.js';
import { addDays, coverageOf, dayBounds, freeSlots, isCalendarDate, validateWorkingIntervals } from './availability.js';
import {
  APPOINTMENT_MAX_DURATION_MIN,
  APPOINTMENT_MAX_RANGE_DAYS,
  APPOINTMENT_MIN_DURATION_MIN,
  APPOINTMENT_REQUEST_KEY_CONSTRAINT,
  APPOINTMENT_STATUSES,
  APPOINTMENT_TYPES,
  AppointmentError,
  appointmentErrorFromDatabase,
  appointmentPgError,
  canChangeStatus,
  isBlockingStatus,
  isProfessionalOverlap,
} from './appointment.types.js';

import type {
  AppointmentBackend,
  AppointmentRequestOperation,
  AppointmentRequestRow,
  AppointmentRow,
  AppointmentUpdate,
  AppointmentVisibility,
  BusyRow,
  TimeOffRow,
} from './appointment.repository.js';
import type {
  Appointment,
  AppointmentProfessional,
  LinkOpportunityInput,
  AppointmentClock,
  AppointmentContext,
  AppointmentListQuery,
  AppointmentLog,
  AppointmentResult,
  AppointmentScope,
  AppointmentStatus,
  AvailabilityQuery,
  AvailabilityResult,
  CreateAppointmentInput,
  RescheduleAppointmentInput,
  SetAppointmentStatusOptions,
  TimeOff,
  TimeOffInput,
  TimeOffResult,
  WorkingHours,
  WorkingHoursInput,
} from './appointment.types.js';
import type { TimeInterval } from './availability.js';

const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Identificador da pessoa (profissional): até 200 caracteres visíveis, sem espaço nem caractere de controle (como na E1). */
const MEMBER_PATTERN = /^[\p{L}\p{N}\p{P}\p{S}]{1,200}$/u;
/** Instante com o fuso ESCRITO (`Z` ou `±hh:mm`): sem fuso, o resultado dependeria do relógio do servidor. */
const INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/u;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Correção O8 (P-E6-a): o mesmo texto dos técnicos da OS para quem não tem nome cadastrado. */
const UNNAMED_PROFESSIONAL = 'Pessoa sem nome cadastrado';
/** Tentativas de uma escrita diante de corrida (chave repetida, horário recusado pelo banco, impasse). */
const MAX_ATTEMPTS = 4;
/** Impasses seguidos tolerados (cada um custa ~1 s de detecção no Postgres); esgotados → 409 APPOINTMENT_CONCURRENT_UPDATE. */
const MAX_DEADLOCK_ATTEMPTS = 8;

export const sha256Text = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** JSON com chaves ordenadas (a impressão digital do corpo não depende da ordem dos campos). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Instante ISO com fuso escrito → ISO em UTC (`…Z`); data impossível (30/02) ou sem fuso → `null`. */
export function parseInstant(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = INSTANT_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.toISOString().slice(0, 10) !== `${year}-${month}-${day}` || Number(hour) > 23 || Number(minute) > 59) return null;
  const parsed = Date.parse(value.trim());
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** O pedido de criação já conferido (fora da transação). */
interface PreparedCreate {
  keyHash: string;
  professionalMemberId: string;
  slot: { startsAt: string; endsAt: string; durationMin: number };
  type: CreateAppointmentInput['type'];
  title: string;
  notes: string | null;
  customerPartyId: string | null;
  serviceOrderId: string | null;
  businessUnitId: string | null;
  allowOutsideHours: boolean;
  fingerprint: string;
}

export interface AppointmentDependencies<Tx> {
  backend: AppointmentBackend<Tx>;
  clock: AppointmentClock;
  /** FIX-F5-O2: registro do erro engolido na releitura do conflito (sem dado pessoal). Padrão: nenhum. */
  log?: AppointmentLog;
}

function member(value: unknown, field: string): string {
  if (typeof value !== 'string' || !MEMBER_PATTERN.test(value)) {
    throw new AppointmentError('APPOINTMENT_INVALID', { field }, `Campo ${field} fora das regras: use o identificador da pessoa (até 200 caracteres, sem espaços).`);
  }
  return value;
}

function uuidOrNull(value: unknown, code: 'APPOINTMENT_CUSTOMER_NOT_FOUND' | 'APPOINTMENT_SERVICE_ORDER_NOT_FOUND' | 'APPOINTMENT_BUSINESS_UNIT_NOT_FOUND' | 'APPOINTMENT_INVALID', field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new AppointmentError(code, { field });
  return value.toLowerCase();
}

function textField(value: unknown, min: number, max: number, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < min || trimmed.length > max) {
    throw new AppointmentError('APPOINTMENT_INVALID', { field }, `Campo ${field} fora das regras: use de ${min} a ${max} caracteres.`);
  }
  return trimmed;
}

function optionalText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return null;
  return textField(value, 1, max, field);
}

function duration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < APPOINTMENT_MIN_DURATION_MIN || value > APPOINTMENT_MAX_DURATION_MIN) {
    throw new AppointmentError('APPOINTMENT_INVALID', { field: 'durationMin' }, `A duração precisa ser um número inteiro de ${APPOINTMENT_MIN_DURATION_MIN} a ${APPOINTMENT_MAX_DURATION_MIN} minutos.`);
  }
  return value;
}

function instant(value: unknown, field: string): string {
  const parsed = parseInstant(value);
  if (parsed === null) {
    throw new AppointmentError('APPOINTMENT_INVALID', { field }, `Campo ${field} fora das regras: use data e hora com o fuso, por exemplo 2026-12-14T09:00:00-03:00.`);
  }
  return parsed;
}

function timeSlot(startsAtInput: unknown, durationInput: unknown): { startsAt: string; endsAt: string; durationMin: number } {
  const startsAt = instant(startsAtInput, 'startsAt');
  const durationMin = duration(durationInput);
  return { startsAt, endsAt: new Date(Date.parse(startsAt) + durationMin * MINUTE_MS).toISOString(), durationMin };
}

function range(fromInput: unknown, toInput: unknown, code: 'APPOINTMENT_RANGE_INVALID' | 'APPOINTMENT_TIME_OFF_INVALID'): { from: string; to: string } {
  const from = parseInstant(fromInput);
  const to = parseInstant(toInput);
  if (from === null || to === null || Date.parse(to) <= Date.parse(from) || Date.parse(to) - Date.parse(from) > APPOINTMENT_MAX_RANGE_DAYS * DAY_MS) {
    throw new AppointmentError(code);
  }
  return { from, to };
}

const interval = (row: { startsAt: string; endsAt: string }): TimeInterval => ({ start: Date.parse(row.startsAt), end: Date.parse(row.endsAt) });

function hhmm(instantIso: string, timeZone: string): { date: string; time: string } {
  const local = localTimeOf(new Date(instantIso), timeZone);
  const [year, month, day] = local.date.split('-');
  return { date: `${day}/${month}/${year}`, time: `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}` };
}

function conflictError(busy: BusyRow | null, timeZone: string): AppointmentError {
  if (busy === null) return new AppointmentError('APPOINTMENT_PROFESSIONAL_CONFLICT', { conflictsWith: null });
  const start = hhmm(busy.startsAt, timeZone);
  const end = hhmm(busy.endsAt, timeZone);
  const until = start.date === end.date ? end.time : `${end.date} ${end.time}`;
  return new AppointmentError('APPOINTMENT_PROFESSIONAL_CONFLICT', { conflictsWith: { startsAt: busy.startsAt, endsAt: busy.endsAt } },
    `Este profissional já tem um agendamento em ${start.date} das ${start.time} às ${until}. Escolha um dos horários livres.`);
}

function appointmentView(row: AppointmentRow): Appointment {
  return {
    id: row.id, professionalMemberId: row.professionalMemberId, customerPartyId: row.customerPartyId, serviceOrderId: row.serviceOrderId,
    businessUnitId: row.businessUnitId, startsAt: row.startsAt, endsAt: row.endsAt,
    durationMin: Math.round((Date.parse(row.endsAt) - Date.parse(row.startsAt)) / MINUTE_MS), status: row.status, type: row.type, title: row.title,
    notes: row.notes, outsideWorkingHours: row.outsideWorkingHours, version: row.version, legacyRecordId: row.legacyRecordId,
    opportunityId: row.crmOpportunityId, createdAt: row.createdAt, updatedAt: row.updatedAt, createdBy: row.createdBy, updatedBy: row.updatedBy,
  };
}

/** Só o que o UPDATE grava (FIX-F5-O2: tipo restrito). */
function updateOf(row: AppointmentRow): AppointmentUpdate {
  return { id: row.id, startsAt: row.startsAt, endsAt: row.endsAt, status: row.status, outsideWorkingHours: row.outsideWorkingHours, version: row.version,
    updatedAt: row.updatedAt, updatedBy: row.updatedBy };
}

function timeOffView(row: TimeOffRow): TimeOff {
  return { id: row.id, professionalMemberId: row.professionalMemberId, startsAt: row.startsAt, endsAt: row.endsAt, reason: row.reason, createdAt: row.createdAt, createdBy: row.createdBy };
}

/** Resumo da trilha sem dado pessoal (nada de título, observação ou cliente: só ids, horários e estado). */
function auditAfter(row: AppointmentRow): Record<string, unknown> {
  return {
    professionalMemberId: row.professionalMemberId, startsAt: row.startsAt, endsAt: row.endsAt, status: row.status, type: row.type,
    serviceOrderId: row.serviceOrderId, businessUnitId: row.businessUnitId, outsideWorkingHours: row.outsideWorkingHours, version: row.version,
  };
}

export class AppointmentService<Tx> {
  constructor(private readonly deps: AppointmentDependencies<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  private now(): string {
    return this.deps.clock.now().toISOString();
  }

  /** Transação da empresa; erro de gatilho/SQLSTATE do banco vira o código do domínio. */
  private async transaction<T>(scope: AppointmentScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, work);
    } catch (error) {
      throw appointmentErrorFromDatabase(error) ?? error;
    }
  }

  /** Transação de uma tentativa de escrita: os erros de corrida (que valem nova tentativa) saem crus para `withRaces`. */
  private async attemptTransaction<T>(scope: AppointmentScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, work);
    } catch (error) {
      if (isProfessionalOverlap(error) || this.isRequestConflict(error) || this.isDeadlock(error)) throw error;
      throw appointmentErrorFromDatabase(error) ?? error;
    }
  }

  private isRequestConflict(error: unknown): boolean {
    const pg = appointmentPgError(error);
    return pg.code === '23505' && pg.constraint === APPOINTMENT_REQUEST_KEY_CONSTRAINT;
  }

  /**
   * Impasse (40P01) ou falha de serialização (40001): com a exclusão de horário, gravações simultâneas que esperam umas
   * pelas outras podem se travar (documentado no Postgres); o banco desfaz uma delas, que tenta de novo.
   */
  private isDeadlock(error: unknown): boolean {
    const code = appointmentPgError(error).code;
    return code === '40P01' || code === '40001';
  }

  private visibility(ctx: AppointmentContext): AppointmentVisibility {
    return { ownerId: ctx.ownOnly ? ctx.actorId : null, unitIds: ctx.unitIds };
  }

  private keyHash(key: unknown): string {
    if (typeof key !== 'string' || !IDEMPOTENCY_PATTERN.test(key)) throw new AppointmentError('APPOINTMENT_IDEMPOTENCY_KEY_INVALID');
    return sha256Text(key);
  }

  /** Mesma operação, mesmo agendamento, mesma pessoa e mesmo corpo → replay; qualquer diferença → 409 (sem dizer de quem é a chave). */
  private matchesRequest(existing: AppointmentRequestRow, expected: { operation: AppointmentRequestOperation; appointmentId?: string; actorId: string; fingerprint: string }): void {
    if (existing.operation !== expected.operation || existing.actorId !== expected.actorId || existing.fingerprint !== expected.fingerprint
      || (expected.appointmentId !== undefined && existing.appointmentId !== expected.appointmentId)) {
      throw new AppointmentError('APPOINTMENT_IDEMPOTENCY_CONFLICT');
    }
  }

  /** "Só os seus" na agenda de outra pessoa → 403 (o profissional não é um registro: não há o que esconder com 404). */
  private assertOwnProfessional(ctx: AppointmentContext, professionalMemberId: string): void {
    if (ctx.ownOnly && professionalMemberId !== ctx.actorId) throw new AppointmentError('ACCESS_OWN_ONLY');
  }

  private resolveUnit(ctx: AppointmentContext, requested: string | null): string | null {
    if (requested !== null && ctx.unitIds !== null && !ctx.unitIds.includes(requested)) throw new AppointmentError('APPOINTMENT_BUSINESS_UNIT_DENIED');
    return requested;
  }

  /** O profissional é pessoa ativa da empresa (como o técnico e o vendedor da OS, FIX-F5-O1); senão 422. */
  private async assertMember(tx: Tx, scope: AppointmentScope, professionalMemberId: string): Promise<void> {
    if (!(await this.repository.professionalIsMember(tx, scope, professionalMemberId))) throw new AppointmentError('APPOINTMENT_PROFESSIONAL_NOT_FOUND');
  }

  /** O agendamento visível para quem age (travado em T1 quando `lock`), ou o 404 único. */  private async loadVisible(tx: Tx, ctx: AppointmentContext, id: string, lock: boolean): Promise<AppointmentRow> {
    const row = UUID.test(id) ? await this.repository.findAppointment(tx, ctx, id, this.visibility(ctx), lock) : null;
    if (!row) throw new AppointmentError('APPOINTMENT_NOT_FOUND');
    return row;
  }

  /** Fuso do expediente do profissional (ou da empresa, sem expediente) e os intervalos (`null` = sem expediente). */
  private async scheduleOf(tx: Tx, scope: AppointmentScope, professionalMemberId: string) {
    const hours = await this.repository.getWorkingHours(tx, scope, professionalMemberId);
    return { timeZone: hours?.timeZone ?? await this.repository.companyTimeZone(tx, scope), intervals: hours?.intervals ?? null };
  }

  /** Fora do expediente ou na folga sem a confirmação da pessoa → 422; devolve se ficou fora (para gravar a marca). */
  private async checkWorkingHours(tx: Tx, scope: AppointmentScope, professionalMemberId: string, slot: { startsAt: string; endsAt: string }, allowOutsideHours: boolean): Promise<{ outside: boolean; timeZone: string }> {
    const schedule = await this.scheduleOf(tx, scope, professionalMemberId);
    const timeOff = await this.repository.listTimeOff(tx, scope, professionalMemberId, slot.startsAt, slot.endsAt);
    const result = coverageOf({ ...interval(slot), timeZone: schedule.timeZone, intervals: schedule.intervals, timeOff: timeOff.map(interval) });
    if (result !== 'dentro' && !allowOutsideHours) {
      throw new AppointmentError('APPOINTMENT_OUTSIDE_WORKING_HOURS', { reason: result, timeZone: schedule.timeZone },
        result === 'folga'
          ? 'O profissional está de folga neste horário. Confirme para agendar mesmo assim ou escolha um horário livre.'
          : undefined);
    }
    return { outside: result !== 'dentro', timeZone: schedule.timeZone };
  }

  /** O banco recusou por sobreposição (corrida): relê o horário que conflita numa transação NOVA e devolve o 409. */
  private async raceConflict(scope: AppointmentScope, professionalMemberId: string, slot: { startsAt: string; endsAt: string }, excludeId: string | null): Promise<AppointmentError> {
    try {
      return await this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
        const busy = await this.repository.findBlockingOverlap(tx, scope, professionalMemberId, slot.startsAt, slot.endsAt, excludeId);
        return conflictError(busy, (await this.scheduleOf(tx, scope, professionalMemberId)).timeZone);
      });
    } catch (error) {
      // A releitura é só para a mensagem: se falhar, o 409 sai sem o horário (nunca um 500). FIX-F5-O2: o erro engolido é
      // registrado — só o código e o tipo (nada de profissional, horário, título ou texto do banco).
      const pg = appointmentPgError(error);
      this.deps.log?.warn({ event: 'appointments.race_conflict_reread_failed', errorCode: pg.code ?? null, errorName: error instanceof Error ? error.name : typeof error },
        'Releitura do horário em conflito falhou; o 409 saiu sem o horário.');
      return conflictError(null, DEFAULT_BUSINESS_TIME_ZONE);
    }
  }

  private async audit(tx: Tx, ctx: AppointmentContext, action: string, recordId: string, summary: string, after: Record<string, unknown>): Promise<void> {
    await ctx.audit({ action, resource: 'calendar', recordId, summary, after }, tx);
  }

  /* ---------------------------------------------------------------------------------------------- */

  /**
   * Cria (calendar: criar). Mesma chave + mesmo corpo = o mesmo agendamento (`replayed`). Transação própria, com novas tentativas.
   * FIX-O19D (T-O18-01): a primeira coisa da transação é a fila da chave (`lockRequestKey`) — as chamadas simultâneas com a
   * mesma chave esperam a primeira confirmar e caem no replay, em vez de disputar o horário pela exclusão (impasse em laço até
   * o tempo limite). Fica aqui e não em `createIn`: `createWithin` (OS, já travada em T1 na transação dela) não ganha trava nova.
   */
  async create(ctx: AppointmentContext, input: CreateAppointmentInput, idempotencyKey: string): Promise<AppointmentResult> {
    const prepared = this.prepareCreate(ctx, input, idempotencyKey);
    const attempt = () => this.attemptTransaction(ctx, async (tx) => {
      await this.repository.lockRequestKey(tx, ctx, prepared.keyHash);
      return this.createIn(tx, ctx, prepared);
    });
    return this.withRaces(attempt, ctx, () => prepared.professionalMemberId, prepared.slot, null);
  }

  /**
   * Porta da E3 (OS → agenda): cria o agendamento na transação de QUEM CHAMA (a OS já travada em T1), sem abrir outra.
   * Mesmas regras de `create`. Conflito visto pela conferência → 409 com o horário; se a recusa vier do banco (23P01 numa
   * corrida), a transação de quem chama fica abortada e o erro sobe cru — quem chama desfaz e traduz com
   * `appointmentErrorFromDatabase` (409 APPOINTMENT_PROFESSIONAL_CONFLICT).
   */
  async createWithin(tx: Tx, ctx: AppointmentContext, input: CreateAppointmentInput, idempotencyKey: string): Promise<AppointmentResult> {
    return this.createIn(tx, ctx, this.prepareCreate(ctx, input, idempotencyKey));
  }

  /** Validação (fora da transação): campos, "só os seus", unidade, horário e impressão digital do corpo. */
  private prepareCreate(ctx: AppointmentContext, input: CreateAppointmentInput, idempotencyKey: string): PreparedCreate {
    const keyHash = this.keyHash(idempotencyKey);
    const professionalMemberId = member(input?.professionalMemberId, 'profissional');
    this.assertOwnProfessional(ctx, professionalMemberId);
    const slot = timeSlot(input.startsAt, input.durationMin);
    if (!(APPOINTMENT_TYPES as readonly string[]).includes(input.type)) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'type' });
    const type = input.type;
    const title = textField(input.title, 1, 200, 'título');
    const notes = optionalText(input.notes, 5000, 'observações');
    const customerPartyId = uuidOrNull(input.customerPartyId, 'APPOINTMENT_CUSTOMER_NOT_FOUND', 'cliente');
    const serviceOrderId = uuidOrNull(input.serviceOrderId, 'APPOINTMENT_SERVICE_ORDER_NOT_FOUND', 'ordem de serviço');
    const businessUnitId = this.resolveUnit(ctx, uuidOrNull(input.businessUnitId, 'APPOINTMENT_BUSINESS_UNIT_NOT_FOUND', 'unidade'));
    const allowOutsideHours = input.allowOutsideHours === true;
    const fingerprint = sha256Text(canonicalJson({
      professionalMemberId, startsAt: slot.startsAt, durationMin: slot.durationMin, type, title, notes, customerPartyId, serviceOrderId,
      businessUnitId, allowOutsideHours,
    }));
    return { keyHash, professionalMemberId, slot, type, title, notes, customerPartyId, serviceOrderId, businessUnitId, allowOutsideHours, fingerprint };
  }

  private async createIn(tx: Tx, ctx: AppointmentContext, prepared: PreparedCreate): Promise<AppointmentResult> {
    const { keyHash, professionalMemberId, slot, customerPartyId, serviceOrderId, businessUnitId, fingerprint } = prepared;
    const replay = async (): Promise<AppointmentResult | null> => {
      const existing = await this.repository.findRequest(tx, ctx, keyHash);
      if (!existing) return null;
      this.matchesRequest(existing, { operation: 'create', actorId: ctx.actorId, fingerprint });
      const row = await this.repository.findAppointment(tx, ctx, existing.appointmentId ?? '', this.visibility(ctx), false);
      if (!row) throw new AppointmentError('APPOINTMENT_IDEMPOTENCY_CONFLICT');
      return { appointment: appointmentView(row), replayed: true };
    };
    const first = await replay();
    if (first) return first;
    await this.assertMember(tx, ctx, professionalMemberId);
    const customer = customerPartyId === null ? null : await this.repository.findCustomer(tx, ctx, customerPartyId);
    if (customerPartyId !== null && (customer === null || ctx.reachesParty?.(customer) === false)) throw new AppointmentError('APPOINTMENT_CUSTOMER_NOT_FOUND');
    if (serviceOrderId !== null && !(await this.repository.serviceOrderVisible(tx, ctx, serviceOrderId, ctx.ownOnly ? ctx.actorId : null))) {
      throw new AppointmentError('APPOINTMENT_SERVICE_ORDER_NOT_FOUND');
    }
    if (businessUnitId !== null && !(await this.repository.businessUnitExists(tx, ctx, businessUnitId))) throw new AppointmentError('APPOINTMENT_BUSINESS_UNIT_NOT_FOUND');
    const hours = await this.checkWorkingHours(tx, ctx, professionalMemberId, slot, prepared.allowOutsideHours);
    const busy = await this.repository.findBlockingOverlap(tx, ctx, professionalMemberId, slot.startsAt, slot.endsAt, null);
    if (busy) {
      // READ COMMITTED: a MESMA requisição pode ter sido gravada entre a primeira leitura da chave e esta (o agendamento e
      // a chave entram juntos no COMMIT). Agendamento visível ⇒ chave visível: relê antes de dizer que é conflito.
      const late = await replay();
      if (late) return late;
      throw conflictError(busy, hours.timeZone);
    }
    const at = this.now();
    const row: AppointmentRow = {
      id: randomUUID(), professionalMemberId, customerPartyId, serviceOrderId, businessUnitId, startsAt: slot.startsAt, endsAt: slot.endsAt,
      status: 'agendado', type: prepared.type, title: prepared.title, notes: prepared.notes, outsideWorkingHours: hours.outside, version: 1,
      legacyRecordId: null, crmOpportunityId: null, createdAt: at, updatedAt: at, createdBy: ctx.actorId, updatedBy: ctx.actorId,
    };
    await this.repository.insertAppointment(tx, ctx, row);
    await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'create', fingerprint, appointmentId: row.id, timeOffId: null, actorId: ctx.actorId, createdAt: at });
    await this.audit(tx, ctx, 'appointments.created', row.id, 'Agendamento criado.', auditAfter(row));
    return { appointment: appointmentView(row), replayed: false };
  }

  /**
   * Corridas (cada tentativa é uma transação nova, depois do ROLLBACK da anterior; nunca duas abertas ao mesmo tempo):
   * - a chave de repetição estourou, ou impasse/serialização → refaz (cai no replay, ou na conferência que já enxerga o
   *   vencedor);
   * - o banco recusou o horário (23P01) → refaz: se a outra gravação era a MESMA requisição (mesma chave), vira replay;
   *   senão a conferência enxerga o vencedor e devolve o 409 com o horário. Persistindo, relê e devolve o 409.
   * Esgotadas as tentativas: impasse → 409 APPOINTMENT_CONCURRENT_UPDATE (nunca 500).
   */
  private async withRaces<T>(attempt: () => Promise<T>, scope: AppointmentScope, professional: () => string | null, slot: { startsAt: string; endsAt: string } | null, excludeId: string | null): Promise<T> {
    // Orçamentos separados: um impasse (o banco espera ~1 s para detectar) não gasta a nova tentativa que vira replay ou
    // a conferência com o horário depois de uma recusa 23P01 — senão uma rajada de impasses terminaria em 409 sem replay.
    const used = { overlap: 0, deadlock: 0, request: 0 };
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (isProfessionalOverlap(error)) {
          if (++used.overlap < MAX_ATTEMPTS) continue;
          const who = professional();
          throw who !== null && slot !== null ? await this.raceConflict(scope, who, slot, excludeId) : conflictError(null, DEFAULT_BUSINESS_TIME_ZONE);
        }
        if (this.isDeadlock(error) && ++used.deadlock < MAX_DEADLOCK_ATTEMPTS) {
          // Espera curta com sorteio antes de tentar de novo: sem ela, quem perdeu o impasse volta junto com os outros e
          // entra em outro impasse (a exclusão faz cada gravação esperar pelas outras em andamento).
          await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 60) * used.deadlock));
          continue;
        }
        if (this.isRequestConflict(error) && ++used.request < MAX_ATTEMPTS) continue;
        throw appointmentErrorFromDatabase(error) ?? error;
      }
    }
  }

  /** Remarca (calendar: editar) só agendado/confirmado; `expectedVersion` diferente → 409; para o próprio horário não conflita. */
  async reschedule(ctx: AppointmentContext, id: string, input: RescheduleAppointmentInput, expectedVersion: number): Promise<AppointmentResult> {
    const slot = timeSlot(input?.startsAt, input?.durationMin);
    const allowOutsideHours = input.allowOutsideHours === true;
    const keyHash = input.idempotencyKey === undefined ? null : this.keyHash(input.idempotencyKey);
    const fingerprint = sha256Text(canonicalJson({ id, startsAt: slot.startsAt, durationMin: slot.durationMin, allowOutsideHours, expectedVersion }));
    let professionalMemberId = '';
    const attempt = () => this.attemptTransaction(ctx, (tx) => this.rescheduleIn(tx, ctx, id, slot, allowOutsideHours, keyHash, fingerprint, expectedVersion, (who) => { professionalMemberId = who; }, true));
    return this.withRaces(attempt, ctx, () => professionalMemberId || null, slot, id);
  }

  /**
   * F5-E3 (porta da OS → agenda): remarca na transação de QUEM CHAMA (a OS já travada em T1), sem abrir outra. Mesmas regras
   * de `reschedule`; a recusa do banco numa corrida (23P01) sobe crua (quem chama desfaz e traduz).
   */
  async rescheduleWithin(tx: Tx, ctx: AppointmentContext, id: string, input: RescheduleAppointmentInput, expectedVersion: number): Promise<AppointmentResult> {
    const slot = timeSlot(input?.startsAt, input?.durationMin);
    const allowOutsideHours = input.allowOutsideHours === true;
    const keyHash = input.idempotencyKey === undefined ? null : this.keyHash(input.idempotencyKey);
    const fingerprint = sha256Text(canonicalJson({ id, startsAt: slot.startsAt, durationMin: slot.durationMin, allowOutsideHours, expectedVersion }));
    return this.rescheduleIn(tx, ctx, id, slot, allowOutsideHours, keyHash, fingerprint, expectedVersion, () => undefined);
  }

  private async rescheduleIn(tx: Tx, ctx: AppointmentContext, id: string, slot: { startsAt: string; endsAt: string; durationMin: number }, allowOutsideHours: boolean,
    keyHash: string | null, fingerprint: string, expectedVersion: number, seen: (professionalMemberId: string) => void, fromAgenda = false): Promise<AppointmentResult> {
    const row = await this.loadVisible(tx, ctx, id, true);
    seen(row.professionalMemberId);
    if (keyHash !== null) {
      const existing = await this.repository.findRequest(tx, ctx, keyHash);
      if (existing) {
        this.matchesRequest(existing, { operation: 'reschedule', appointmentId: row.id, actorId: ctx.actorId, fingerprint });
        return { appointment: appointmentView(row), replayed: true };
      }
    }
    if (!Number.isInteger(expectedVersion) || row.version !== expectedVersion) throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
    if (!isBlockingStatus(row.status)) throw new AppointmentError('APPOINTMENT_NOT_RESCHEDULABLE');
    if (fromAgenda) await this.assertNotManagedByServiceOrder(tx, ctx, row);
    const hours = await this.checkWorkingHours(tx, ctx, row.professionalMemberId, slot, allowOutsideHours);
    const busy = await this.repository.findBlockingOverlap(tx, ctx, row.professionalMemberId, slot.startsAt, slot.endsAt, row.id);
    if (busy) throw conflictError(busy, hours.timeZone);
    const at = this.now();
    const next: AppointmentRow = { ...row, startsAt: slot.startsAt, endsAt: slot.endsAt, outsideWorkingHours: hours.outside, version: row.version + 1, updatedAt: at, updatedBy: ctx.actorId };
    if (!(await this.repository.updateAppointment(tx, ctx, updateOf(next), row.version))) throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
    if (keyHash !== null) await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'reschedule', fingerprint, appointmentId: row.id, timeOffId: null, actorId: ctx.actorId, createdAt: at });
    await this.audit(tx, ctx, 'appointments.rescheduled', row.id, 'Agendamento remarcado.', { ...auditAfter(next), previousStartsAt: row.startsAt, previousEndsAt: row.endsAt });
    return { appointment: appointmentView(next), replayed: false };
  }

  /** Muda o estado (calendar: editar): confirmar, concluir, cancelar, falta. Mesmo estado = nada muda (`replayed`). */
  async setStatus(ctx: AppointmentContext, id: string, status: AppointmentStatus, options: SetAppointmentStatusOptions = {}): Promise<AppointmentResult> {
    if (!(APPOINTMENT_STATUSES as readonly string[]).includes(status)) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'status' });
    const keyHash = options.idempotencyKey === undefined ? null : this.keyHash(options.idempotencyKey);
    const fingerprint = sha256Text(canonicalJson({ id, status, expectedVersion: options.expectedVersion ?? null }));
    const attempt = () => this.attemptTransaction(ctx, (tx) => this.setStatusIn(tx, ctx, id, status, options, keyHash, fingerprint, true));
    // Mudar o estado nunca passa para um estado que ocupa horário: não há conflito de horário a traduzir aqui.
    return this.withRaces(attempt, ctx, () => null, null, id);
  }

  /** F5-E3 (porta da OS → agenda): muda o estado na transação de QUEM CHAMA (cancelar o agendamento da OS cancelada). */
  async setStatusWithin(tx: Tx, ctx: AppointmentContext, id: string, status: AppointmentStatus, options: SetAppointmentStatusOptions = {}): Promise<AppointmentResult> {
    if (!(APPOINTMENT_STATUSES as readonly string[]).includes(status)) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'status' });
    const keyHash = options.idempotencyKey === undefined ? null : this.keyHash(options.idempotencyKey);
    const fingerprint = sha256Text(canonicalJson({ id, status, expectedVersion: options.expectedVersion ?? null }));
    return this.setStatusIn(tx, ctx, id, status, options, keyHash, fingerprint);
  }

  private async setStatusIn(tx: Tx, ctx: AppointmentContext, id: string, status: AppointmentStatus, options: SetAppointmentStatusOptions, keyHash: string | null,
    fingerprint: string, fromAgenda = false): Promise<AppointmentResult> {
    const row = await this.loadVisible(tx, ctx, id, true);
    if (keyHash !== null) {
      const existing = await this.repository.findRequest(tx, ctx, keyHash);
      if (existing) {
        this.matchesRequest(existing, { operation: 'status', appointmentId: row.id, actorId: ctx.actorId, fingerprint });
        return { appointment: appointmentView(row), replayed: true };
      }
    }
    if (options.expectedVersion !== undefined && row.version !== options.expectedVersion) throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
    if (row.status === status) return { appointment: appointmentView(row), replayed: true };
    if (!canChangeStatus(row.status, status)) throw new AppointmentError('APPOINTMENT_INVALID_STATUS_TRANSITION', { from: row.status, to: status });
    if (fromAgenda && (status === 'cancelado' || status === 'faltou')) await this.assertNotManagedByServiceOrder(tx, ctx, row);
    const at = this.now();
    const next: AppointmentRow = { ...row, status, version: row.version + 1, updatedAt: at, updatedBy: ctx.actorId };
    if (!(await this.repository.updateAppointment(tx, ctx, updateOf(next), row.version))) throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
    if (keyHash !== null) await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'status', fingerprint, appointmentId: row.id, timeOffId: null, actorId: ctx.actorId, createdAt: at });
    await this.audit(tx, ctx, 'appointments.status_changed', row.id, `Agendamento passou de ${row.status} para ${status}.`, { ...auditAfter(next), previousStatus: row.status });
    return { appointment: appointmentView(next), replayed: false };
  }

  /**
   * FIX-O10C (1B-B-03, Ruling R-O10C-03): o agendamento ATIVO de uma OS `agendada` é a visita da OS. Desmarcar (cancelar,
   * falta) ou remarcar pela Agenda deixaria a OS agendada sem visita (a OS não volta para aberta), então a Agenda recusa e
   * manda fazer pela OS: agendar de novo remarca (`rescheduleWithin`) e cancelar a OS cancela o agendamento
   * (`setStatusWithin`) — os caminhos `*Within` da OS não passam por aqui. OS em outro estado não trava a Agenda.
   */
  private async assertNotManagedByServiceOrder(tx: Tx, ctx: AppointmentContext, row: AppointmentRow): Promise<void> {
    if (row.serviceOrderId === null || !isBlockingStatus(row.status)) return;
    if ((await this.repository.serviceOrderStatus(tx, ctx, row.serviceOrderId)) !== 'agendada') return;
    throw new AppointmentError('APPOINTMENT_MANAGED_BY_SERVICE_ORDER', { serviceOrderId: row.serviceOrderId });
  }

  async get(ctx: AppointmentContext, id: string): Promise<Appointment> {
    return this.transaction(ctx, async (tx) => appointmentView(await this.loadVisible(tx, ctx, id, false)));
  }

  /**
   * Correção O8 (P-E6-a): a equipe para a agenda (calendar: ver) — pessoas ativas da empresa, só id e nome, por nome
   * (ordem do português) e id. Cadastro de trabalho: "só os seus" também lê (precisa dos nomes). Unidades: só o dono vê
   * todos; os demais, quem não tem unidade e quem tem uma das unidades da sessão (lista vazia = só quem não tem unidade).
   */
  async professionals(ctx: AppointmentContext): Promise<AppointmentProfessional[]> {
    const members = await this.transaction(ctx, (tx) => this.repository.listProfessionals(tx, ctx, ctx.unitIds));
    const collator = new Intl.Collator('pt-BR', { sensitivity: 'base' });
    return members.map((member) => ({ id: member.id, name: member.name ?? UNNAMED_PROFESSIONAL }))
      .sort((left, right) => collator.compare(left.name, right.name) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }

  /**
   * Correção O8 (P-E6-b): liga a oportunidade do funil criada a partir do agendamento (calendar: editar). Uma transação: T1
   * o agendamento visível (`FOR UPDATE`; alheio/outra empresa → 404) → chave de repetição → a mesma oportunidade já ligada
   * devolve o mesmo (`replayed`); outra → 409 APPOINTMENT_OPPORTUNITY_LINKED → `expectedVersion` velho → 409 → oportunidade
   * desta empresa (outra ou inexistente → 404) → grava (versão + 1), chave e trilha `appointments.opportunity_linked`.
   */
  async linkOpportunity(ctx: AppointmentContext, id: string, input: LinkOpportunityInput): Promise<AppointmentResult> {
    const keyHash = this.keyHash(input?.idempotencyKey);
    const opportunityId = typeof input.opportunityId === 'string' && UUID.test(input.opportunityId) ? input.opportunityId.toLowerCase() : null;
    if (opportunityId === null) throw new AppointmentError('APPOINTMENT_OPPORTUNITY_NOT_FOUND');
    const expectedVersion = input.expectedVersion;
    const fingerprint = sha256Text(canonicalJson({ id, opportunityId, expectedVersion }));
    const attempt = () => this.attemptTransaction(ctx, async (tx): Promise<AppointmentResult> => {
      const row = await this.loadVisible(tx, ctx, id, true);
      const existing = await this.repository.findRequest(tx, ctx, keyHash);
      if (existing) {
        this.matchesRequest(existing, { operation: 'opportunity', appointmentId: row.id, actorId: ctx.actorId, fingerprint });
        return { appointment: appointmentView(row), replayed: true };
      }
      if (row.crmOpportunityId !== null) {
        if (row.crmOpportunityId.toLowerCase() === opportunityId) return { appointment: appointmentView(row), replayed: true };
        throw new AppointmentError('APPOINTMENT_OPPORTUNITY_LINKED');
      }
      if (!Number.isInteger(expectedVersion) || row.version !== expectedVersion) throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
      if (!(await this.repository.opportunityExists(tx, ctx, opportunityId))) throw new AppointmentError('APPOINTMENT_OPPORTUNITY_NOT_FOUND');
      const at = this.now();
      const next: AppointmentRow = { ...row, crmOpportunityId: opportunityId, version: row.version + 1, updatedAt: at, updatedBy: ctx.actorId };
      if (!(await this.repository.linkOpportunity(tx, ctx, next, row.version))) throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
      await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'opportunity', fingerprint, appointmentId: row.id, timeOffId: null, actorId: ctx.actorId, createdAt: at });
      await this.audit(tx, ctx, 'appointments.opportunity_linked', row.id, 'Agendamento ligado a uma oportunidade do funil.', { ...auditAfter(next), opportunityId });
      return { appointment: appointmentView(next), replayed: false };
    });
    return this.withRaces(attempt, ctx, () => null, null, id);
  }

  /** Agendamentos que tocam `[from, to)` (até 62 dias), em ordem total: início, profissional, id. */
  async list(ctx: AppointmentContext, query: AppointmentListQuery): Promise<Appointment[]> {
    const window = range(query?.from, query?.to, 'APPOINTMENT_RANGE_INVALID');
    const professionalMemberId = query.professionalMemberId === undefined ? undefined : member(query.professionalMemberId, 'profissional');
    if (ctx.ownOnly && professionalMemberId !== undefined && professionalMemberId !== ctx.actorId) return [];
    const status = query.status?.filter((value) => (APPOINTMENT_STATUSES as readonly string[]).includes(value));
    return this.transaction(ctx, async (tx) => (await this.repository.listAppointments(tx, ctx, {
      ...window, ...(professionalMemberId ? { professionalMemberId } : {}), ...(status ? { status } : {}),
    }, this.visibility(ctx))).map(appointmentView));
  }

  /** Horários livres do profissional no dia (fuso do expediente); é sugestão: quem decide é o banco na gravação. */
  async availability(ctx: AppointmentContext, query: AvailabilityQuery): Promise<AvailabilityResult> {
    const professionalMemberId = member(query?.professionalMemberId, 'profissional');
    this.assertOwnProfessional(ctx, professionalMemberId);
    if (typeof query.date !== 'string' || !isCalendarDate(query.date)) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'date' });
    const durationMin = duration(query.durationMin);
    return this.transaction(ctx, async (tx) => {
      const schedule = await this.scheduleOf(tx, ctx, professionalMemberId);
      const from = new Date(dayBounds(addDays(query.date, -1), schedule.timeZone).start).toISOString();
      const to = new Date(dayBounds(addDays(query.date, 1), schedule.timeZone).end).toISOString();
      const busy = await this.repository.listBusy(tx, ctx, professionalMemberId, from, to);
      const timeOff = await this.repository.listTimeOff(tx, ctx, professionalMemberId, from, to);
      const slots = freeSlots({
        date: query.date, durationMin, timeZone: schedule.timeZone, intervals: schedule.intervals, busy: busy.map(interval), timeOff: timeOff.map(interval),
        notBefore: this.deps.clock.now().getTime(),
      });
      return { professionalMemberId, date: query.date, timeZone: schedule.timeZone, durationMin, workingHoursConfigured: schedule.intervals !== null, slots };
    });
  }

  async getWorkingHours(ctx: AppointmentContext, professionalMemberIdInput: string): Promise<WorkingHours> {
    const professionalMemberId = member(professionalMemberIdInput, 'profissional');
    this.assertOwnProfessional(ctx, professionalMemberId);
    return this.transaction(ctx, async (tx) => {
      const schedule = await this.scheduleOf(tx, ctx, professionalMemberId);
      return { professionalMemberId, timeZone: schedule.timeZone, configured: schedule.intervals !== null, intervals: schedule.intervals ?? [] };
    });
  }

  /** Troca o expediente inteiro do profissional (lista vazia = sem expediente). Fuso: o enviado ou o da empresa. */
  async setWorkingHours(ctx: AppointmentContext, professionalMemberIdInput: string, input: WorkingHoursInput): Promise<WorkingHours> {
    const professionalMemberId = member(professionalMemberIdInput, 'profissional');
    this.assertOwnProfessional(ctx, professionalMemberId);
    const requestedZone = input?.timeZone ?? null;
    if (requestedZone !== null && !isBusinessTimeZone(requestedZone)) throw new AppointmentError('APPOINTMENT_TIME_ZONE_INVALID');
    const intervals = validateWorkingIntervals(input.intervals);
    return this.transaction(ctx, async (tx) => {
      await this.assertMember(tx, ctx, professionalMemberId);
      const timeZone = requestedZone ?? await this.repository.companyTimeZone(tx, ctx);
      const at = this.now();
      await this.repository.replaceWorkingHours(tx, ctx, professionalMemberId, { timeZone, intervals }, ctx.actorId, at);
      // Duas trocas ao mesmo tempo num profissional ainda sem expediente: quem vê linha que não gravou desiste (409).
      const written = await this.repository.getWorkingHours(tx, ctx, professionalMemberId);
      if (canonicalJson(written?.intervals ?? []) !== canonicalJson(intervals) || (written !== null && written.timeZone !== timeZone)) {
        throw new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
      }
      await this.audit(tx, ctx, 'appointments.working_hours_set', professionalMemberId, 'Expediente do profissional alterado.', { professionalMemberId, timeZone, intervals });
      return { professionalMemberId, timeZone: intervals.length > 0 ? timeZone : await this.repository.companyTimeZone(tx, ctx), configured: intervals.length > 0, intervals };
    });
  }

  async listTimeOff(ctx: AppointmentContext, professionalMemberIdInput: string, query: { from: string; to: string }): Promise<TimeOff[]> {
    const professionalMemberId = member(professionalMemberIdInput, 'profissional');
    this.assertOwnProfessional(ctx, professionalMemberId);
    const window = range(query?.from, query?.to, 'APPOINTMENT_RANGE_INVALID');
    return this.transaction(ctx, async (tx) => (await this.repository.listTimeOff(tx, ctx, professionalMemberId, window.from, window.to)).map(timeOffView));
  }

  /**
   * Inclui folga. FIX-F5-O2: `idempotencyKey` opcional — a mesma chave e o mesmo corpo devolvem a mesma folga (`replayed`,
   * nada duplica); outro corpo, ou a folga daquela chave já removida → 409 (a chave já foi usada). Duas chamadas simultâneas
   * com a mesma chave: a segunda estoura a chave única, refaz e cai na repetição.
   */
  async addTimeOff(ctx: AppointmentContext, input: TimeOffInput): Promise<TimeOffResult> {
    const professionalMemberId = member(input?.professionalMemberId, 'profissional');
    this.assertOwnProfessional(ctx, professionalMemberId);
    const window = range(input.startsAt, input.endsAt, 'APPOINTMENT_TIME_OFF_INVALID');
    const reason = optionalText(input.reason, 500, 'motivo');
    const keyHash = input.idempotencyKey === undefined ? null : this.keyHash(input.idempotencyKey);
    const fingerprint = sha256Text(canonicalJson({ professionalMemberId, startsAt: window.from, endsAt: window.to, reason }));
    const attempt = () => this.attemptTransaction(ctx, async (tx): Promise<TimeOffResult> => {
      if (keyHash !== null) {
        const existing = await this.repository.findRequest(tx, ctx, keyHash);
        if (existing) {
          this.matchesRequest(existing, { operation: 'time_off', actorId: ctx.actorId, fingerprint });
          const previous = existing.timeOffId === null ? null : await this.repository.findTimeOff(tx, ctx, existing.timeOffId, null, false);
          if (!previous) throw new AppointmentError('APPOINTMENT_IDEMPOTENCY_CONFLICT');
          return { timeOff: timeOffView(previous), replayed: true };
        }
      }
      await this.assertMember(tx, ctx, professionalMemberId);
      const at = this.now();
      const row: TimeOffRow = { id: randomUUID(), professionalMemberId, startsAt: window.from, endsAt: window.to, reason, createdAt: at, createdBy: ctx.actorId };
      await this.repository.insertTimeOff(tx, ctx, row);
      if (keyHash !== null) {
        await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'time_off', fingerprint, appointmentId: null, timeOffId: row.id, actorId: ctx.actorId, createdAt: at });
      }
      await this.audit(tx, ctx, 'appointments.time_off_added', row.id, 'Folga do profissional incluída.', { professionalMemberId, startsAt: row.startsAt, endsAt: row.endsAt });
      return { timeOff: timeOffView(row), replayed: false };
    });
    // Folga não ocupa horário de agendamento: não há conflito de horário a traduzir aqui.
    return this.withRaces(attempt, ctx, () => null, null, null);
  }

  async removeTimeOff(ctx: AppointmentContext, id: string): Promise<TimeOff> {
    return this.transaction(ctx, async (tx) => {
      // Sem trava: dz23_app não altera folga, só apaga; de dois pedidos juntos, um apaga e o outro recebe o 404.
      const row = UUID.test(id) ? await this.repository.findTimeOff(tx, ctx, id, ctx.ownOnly ? ctx.actorId : null, false) : null;
      if (!row || !(await this.repository.deleteTimeOff(tx, ctx, row.id))) throw new AppointmentError('APPOINTMENT_TIME_OFF_NOT_FOUND');
      await this.audit(tx, ctx, 'appointments.time_off_removed', row.id, 'Folga do profissional removida.', { professionalMemberId: row.professionalMemberId, startsAt: row.startsAt, endsAt: row.endsAt });
      return timeOffView(row);
    });
  }
}
