/**
 * F5-E2 (REQ-F5-084, 085, 036): agenda tipada — tipos, estados e erros.
 *
 * Datas (ADR-0002): `startsAt`/`endsAt` são INSTANTES (texto ISO-8601 em UTC na saída; na entrada só com o fuso escrito,
 * `Z` ou `±hh:mm` — sem fuso o servidor teria de adivinhar e o resultado dependeria do relógio dele). O expediente do
 * profissional é hora LOCAL (minutos do dia, dia da semana 0 = domingo) no fuso IANA gravado com ele (padrão: o fuso da
 * empresa, `public.companies.timezone`). O dia de negócio (`date`, `AAAA-MM-DD`) é sempre o do fuso do expediente.
 *
 * Conflito de horário: quem decide é o BANCO (restrição de exclusão `appointments_professional_no_overlap`, intervalo
 * `[início, fim)`, só para `agendado`/`confirmado`); a conferência antes da gravação só serve para dar a mensagem com o
 * horário que conflita. `availability` é sugestão.
 */
import type { PartyReach } from '../parties/party-reach.js';
import type { AuditEvent } from '../audit-trail/audit-trail.service.js';

export const APPOINTMENT_STATUSES = ['agendado', 'confirmado', 'concluido', 'cancelado', 'faltou'] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/** Estados que ocupam o horário do profissional (os mesmos do `WHERE` da exclusão no banco e do JSON antigo). */
export const APPOINTMENT_BLOCKING_STATUSES = ['agendado', 'confirmado'] as const satisfies readonly AppointmentStatus[];

/** Mesmos tipos do recurso JSON antigo `calendar` (`workspace-records.validation.ts`). */
export const APPOINTMENT_TYPES = ['reuniao', 'demo', 'ligacao', 'visita', 'servico', 'outro'] as const;
export type AppointmentType = (typeof APPOINTMENT_TYPES)[number];

/**
 * Transições de estado (a MESMA lista do gatilho `dz23_private.f5_appointment_guard`). `concluido`, `cancelado` e
 * `faltou` são finais: não mudam de estado nem de horário.
 */
export const APPOINTMENT_STATUS_TRANSITIONS: Readonly<Record<AppointmentStatus, readonly AppointmentStatus[]>> = Object.freeze({
  agendado: ['confirmado', 'concluido', 'cancelado', 'faltou'],
  confirmado: ['concluido', 'cancelado', 'faltou'],
  concluido: [],
  cancelado: [],
  faltou: [],
});

export const APPOINTMENT_MIN_DURATION_MIN = 5;
export const APPOINTMENT_MAX_DURATION_MIN = 1440;
/** Janela máxima de uma consulta da agenda (lista e folgas), em dias. */
export const APPOINTMENT_MAX_RANGE_DAYS = 62;
/** Intervalos de expediente por profissional (soma da semana). */
export const APPOINTMENT_MAX_WORKING_INTERVALS = 42;

export function isBlockingStatus(status: AppointmentStatus): boolean {
  return (APPOINTMENT_BLOCKING_STATUSES as readonly string[]).includes(status);
}

export function canChangeStatus(from: AppointmentStatus, to: AppointmentStatus): boolean {
  return APPOINTMENT_STATUS_TRANSITIONS[from].includes(to);
}

export interface AppointmentScope {
  tenantId: string;
  companyId: string;
}

/**
 * Quem age (montado pela rota, DEPOIS do perfil). `ownOnly`: a concessão que deu a ação é "só os seus" — a agenda em que
 * a pessoa é o profissional. `unitIds`: unidades de negócio da sessão (`null` = empresa inteira, SÓ o dono; `[]` =
 * nenhuma unidade: vê só os agendamentos sem unidade — FIX-F5-O2); agendamento sem unidade é da empresa inteira (como no
 * JSON antigo). A trilha grava na transação recebida.
 */
export interface AppointmentContext extends AppointmentScope {
  actorId: string;
  requestId: string;
  ownOnly: boolean;
  unitIds: readonly string[] | null;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach;
  audit(event: AuditEvent, transaction?: unknown): Promise<void>;
}

export interface Appointment {
  id: string;
  professionalMemberId: string;
  customerPartyId: string | null;
  /** Porta da E3: o agendamento da OS (`scheduleServiceOrder`) grava a OS aqui (FK composta para `service_orders`). */
  serviceOrderId: string | null;
  businessUnitId: string | null;
  startsAt: string;
  endsAt: string;
  durationMin: number;
  status: AppointmentStatus;
  type: AppointmentType;
  title: string;
  notes: string | null;
  /** Gravado fora do expediente (ou numa folga) com a confirmação da pessoa (`allowOutsideHours`). */
  outsideWorkingHours: boolean;
  version: number;
  legacyRecordId: string | null;
  /** Correção O8 (P-E6-b): oportunidade do funil criada a partir do agendamento (gravada uma vez). */
  opportunityId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

/** Correção O8 (P-E6-a): pessoa da equipe para a agenda — só id e nome (nunca e-mail). */
export interface AppointmentProfessional {
  id: string;
  name: string;
}

/** Correção O8 (P-E6-b): `POST /api/appointments/:id/opportunity`. */
export interface LinkOpportunityInput {
  opportunityId: string;
  expectedVersion: number;
  idempotencyKey: string;
}

export interface AppointmentResult {
  appointment: Appointment;
  replayed: boolean;
}

export interface CreateAppointmentInput {
  professionalMemberId: string;
  customerPartyId?: string | null | undefined;
  startsAt: string;
  durationMin: number;
  type: AppointmentType;
  title: string;
  notes?: string | null | undefined;
  serviceOrderId?: string | null | undefined;
  businessUnitId?: string | null | undefined;
  /** Fora do expediente (ou na folga) sem isto → 422 APPOINTMENT_OUTSIDE_WORKING_HOURS (a tela pergunta e reenvia). */
  allowOutsideHours?: boolean | undefined;
}

export interface RescheduleAppointmentInput {
  startsAt: string;
  durationMin: number;
  allowOutsideHours?: boolean | undefined;
  idempotencyKey?: string | undefined;
}

export interface SetAppointmentStatusOptions {
  expectedVersion?: number | undefined;
  idempotencyKey?: string | undefined;
}

export interface AppointmentListQuery {
  from: string;
  to: string;
  professionalMemberId?: string;
  status?: readonly AppointmentStatus[];
}

export interface WorkingInterval {
  /** 0 = domingo … 6 = sábado (o mesmo de `localTimeOf`). */
  weekday: number;
  /** Minuto do dia, hora local do fuso do expediente: 0 = 00:00. */
  startMinute: number;
  /** Minuto do dia (exclusivo), até 1440 = 24:00. Turno que vira o dia = dois intervalos (22:00–24:00 e 00:00–02:00). */
  endMinute: number;
}

export interface WorkingHours {
  professionalMemberId: string;
  /** Fuso IANA do expediente; sem expediente cadastrado, o fuso da empresa. */
  timeZone: string;
  /** `false` = sem expediente cadastrado: não há restrição de horário e os horários livres cobrem o dia inteiro. */
  configured: boolean;
  intervals: WorkingInterval[];
}

export interface WorkingHoursInput {
  timeZone?: string | null | undefined;
  intervals: readonly WorkingInterval[];
}

export interface TimeOff {
  id: string;
  professionalMemberId: string;
  startsAt: string;
  endsAt: string;
  reason: string | null;
  createdAt: string;
  createdBy: string;
}

export interface TimeOffInput {
  professionalMemberId: string;
  startsAt: string;
  endsAt: string;
  reason?: string | null | undefined;
  /** FIX-F5-O2: opcional; a mesma chave e o mesmo corpo devolvem a mesma folga (`replayed`), outro corpo → 409. */
  idempotencyKey?: string | undefined;
}

export interface TimeOffResult {
  timeOff: TimeOff;
  replayed: boolean;
}

/** Registro de erro sem dado pessoal (o plugin liga no `app.log`). */
export interface AppointmentLog {
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface AvailabilityQuery {
  professionalMemberId: string;
  /** Dia de negócio no fuso do expediente do profissional (`AAAA-MM-DD`). */
  date: string;
  durationMin: number;
}

export interface AvailabilitySlot {
  startsAt: string;
  endsAt: string;
}

export interface AvailabilityResult {
  professionalMemberId: string;
  date: string;
  timeZone: string;
  durationMin: number;
  workingHoursConfigured: boolean;
  slots: AvailabilitySlot[];
}

export interface AppointmentClock {
  now(): Date;
}

/* ------------------------------------------------------------------------------------------------
 * Erros — `{ code, message }` em português com a próxima ação, e o status HTTP.
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  APPOINTMENT_NOT_FOUND: { status: 404, message: 'Agendamento não encontrado nesta empresa. Atualize a agenda e tente de novo.' },
  APPOINTMENT_TIME_OFF_NOT_FOUND: { status: 404, message: 'Folga não encontrada nesta empresa. Atualize a agenda e tente de novo.' },
  APPOINTMENT_PROFESSIONAL_CONFLICT: { status: 409, message: 'Este profissional já tem um agendamento neste horário. Escolha um dos horários livres.' },
  APPOINTMENT_CONCURRENT_UPDATE: { status: 409, message: 'Outra pessoa alterou este agendamento agora há pouco. Atualize a agenda e refaça a alteração.' },
  APPOINTMENT_INVALID_STATUS_TRANSITION: { status: 409, message: 'O agendamento não pode passar para este estado agora. Concluído, cancelado e falta são finais.' },
  APPOINTMENT_NOT_RESCHEDULABLE: { status: 409, message: 'Só dá para remarcar um agendamento agendado ou confirmado. Crie um agendamento novo.' },
  APPOINTMENT_MANAGED_BY_SERVICE_ORDER: { status: 409, message: 'Este agendamento é da visita de uma ordem de serviço agendada. Para remarcar, agende de novo pela ordem de serviço; para desmarcar, cancele a ordem de serviço.' },
  APPOINTMENT_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de repetição já foi usada com outro pedido. Gere uma chave nova para um pedido diferente.' },
  APPOINTMENT_IDEMPOTENCY_KEY_INVALID: { status: 400, message: 'Chave de repetição fora do formato: use de 16 a 128 caracteres (letras, números, ponto, dois-pontos, hífen ou sublinhado).' },
  APPOINTMENT_OUTSIDE_WORKING_HOURS: { status: 422, message: 'O horário fica fora do expediente do profissional. Confirme para agendar mesmo assim ou escolha um horário livre.' },
  APPOINTMENT_INVALID: { status: 422, message: 'Agendamento fora das regras. Confira profissional, início com fuso, duração (de 5 a 1440 minutos), tipo e título.' },
  APPOINTMENT_PROFESSIONAL_NOT_FOUND: { status: 422, message: 'Profissional não encontrado entre as pessoas ativas desta empresa. Escolha um profissional da lista.' },
  APPOINTMENT_CUSTOMER_NOT_FOUND: { status: 422, message: 'Cliente não encontrado nesta empresa. Escolha um cliente do cadastro de pessoas.' },
  APPOINTMENT_SERVICE_ORDER_NOT_FOUND: { status: 422, message: 'Ordem de serviço não encontrada nesta empresa. Escolha uma ordem de serviço da lista.' },
  APPOINTMENT_BUSINESS_UNIT_NOT_FOUND: { status: 422, message: 'Unidade de negócio não encontrada nesta empresa. Escolha uma unidade da lista.' },
  APPOINTMENT_BUSINESS_UNIT_DENIED: { status: 403, message: 'Você não tem acesso a esta unidade de negócio. Escolha uma das suas unidades.' },
  APPOINTMENT_WORKING_HOURS_INVALID: { status: 422, message: 'Expediente fora das regras: dia da semana de 0 a 6, início antes do fim (minutos de 0 a 1440) e sem intervalos sobrepostos no mesmo dia.' },
  APPOINTMENT_TIME_OFF_INVALID: { status: 422, message: 'Folga fora das regras: início e fim com fuso, fim depois do início e no máximo 62 dias.' },
  APPOINTMENT_TIME_ZONE_INVALID: { status: 422, message: 'Fuso horário inválido: use o nome IANA, por exemplo America/Sao_Paulo ou America/Manaus.' },
  APPOINTMENT_RANGE_INVALID: { status: 422, message: 'Período da agenda fora das regras: início e fim com fuso, fim depois do início e no máximo 62 dias.' },
  APPOINTMENT_OPPORTUNITY_LINKED: { status: 409, message: 'Este agendamento já está ligado a outra oportunidade. Abra a oportunidade ligada pelo detalhe do agendamento.' },
  APPOINTMENT_OPPORTUNITY_NOT_FOUND: { status: 404, message: 'Oportunidade não encontrada nesta empresa. Atualize o funil e tente de novo.' },
  ACCESS_OWN_ONLY: { status: 403, message: 'Você só pode mexer na sua própria agenda (agendamentos em que você é o profissional).' },
} as const satisfies Record<string, { status: number; message: string }>;

export type AppointmentErrorCode = keyof typeof ERRORS;
export const APPOINTMENT_ERROR_CODES = Object.freeze(Object.keys(ERRORS) as AppointmentErrorCode[]);

export function appointmentErrorStatus(code: AppointmentErrorCode): number {
  return ERRORS[code].status;
}

export class AppointmentError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: AppointmentErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'AppointmentError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Gatilho do banco (HINT `DZ23_<código>`) → código do domínio. */
const HINTS: Readonly<Record<string, AppointmentErrorCode>> = {
  DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION: 'APPOINTMENT_INVALID_STATUS_TRANSITION',
  DZ23_APPOINTMENT_NOT_RESCHEDULABLE: 'APPOINTMENT_NOT_RESCHEDULABLE',
  DZ23_APPOINTMENT_VERSION_REQUIRED: 'APPOINTMENT_CONCURRENT_UPDATE',
  DZ23_APPOINTMENT_OPPORTUNITY_LINKED: 'APPOINTMENT_OPPORTUNITY_LINKED',
};

/** Nome da restrição de exclusão do horário (migração 20261213000400). */
export const APPOINTMENT_OVERLAP_CONSTRAINT = 'appointments_professional_no_overlap';
export const WORKING_HOURS_OVERLAP_CONSTRAINT = 'professional_working_hours_no_overlap';
export const WORKING_HOURS_TIME_ZONE_CONSTRAINT = 'professional_working_hours_one_time_zone';
export const APPOINTMENT_REQUEST_KEY_CONSTRAINT = 'appointment_requests_key_key';

type PgLike = { code?: unknown; hint?: unknown; constraint?: unknown; cause?: unknown };

/** Procura o erro do `pg` na cadeia de causas (o Drizzle embrulha). */
export function appointmentPgError(error: unknown): { code: string | null; hint: string | null; constraint: string | null } {
  let current = error as PgLike | null | undefined;
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
      return {
        code: current.code,
        hint: typeof current.hint === 'string' ? current.hint : null,
        constraint: typeof current.constraint === 'string' ? current.constraint : null,
      };
    }
    current = current.cause as PgLike | null | undefined;
  }
  return { code: null, hint: null, constraint: null };
}

/** O banco recusou por sobreposição de horário do mesmo profissional (23P01 na exclusão da agenda). */
export function isProfessionalOverlap(error: unknown): boolean {
  const pg = appointmentPgError(error);
  return pg.code === '23P01' && pg.constraint === APPOINTMENT_OVERLAP_CONSTRAINT;
}

/** Erro do banco que tem tradução no domínio; `null` = não é um deles (segue como está). */
export function appointmentErrorFromDatabase(error: unknown): AppointmentError | null {
  if (error instanceof AppointmentError) return error;
  const pg = appointmentPgError(error);
  if (pg.code === null) return null;
  if (pg.hint && HINTS[pg.hint]) return new AppointmentError(HINTS[pg.hint]!);
  if (pg.code === '23P01' && pg.constraint === APPOINTMENT_OVERLAP_CONSTRAINT) return new AppointmentError('APPOINTMENT_PROFESSIONAL_CONFLICT', { conflictsWith: null });
  // O serviço já recusou sobreposição no expediente enviado; no banco ela só aparece com duas trocas ao mesmo tempo.
  if (pg.code === '23P01' && (pg.constraint === WORKING_HOURS_OVERLAP_CONSTRAINT || pg.constraint === WORKING_HOURS_TIME_ZONE_CONSTRAINT)) {
    return new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
  }
  if (pg.code === '40P01' || pg.code === '40001' || pg.code === '55P03') return new AppointmentError('APPOINTMENT_CONCURRENT_UPDATE');
  if (pg.code === '23503') {
    if (pg.constraint?.includes('customer')) return new AppointmentError('APPOINTMENT_CUSTOMER_NOT_FOUND');
    if (pg.constraint?.includes('service_order')) return new AppointmentError('APPOINTMENT_SERVICE_ORDER_NOT_FOUND');
    if (pg.constraint?.includes('business_unit')) return new AppointmentError('APPOINTMENT_BUSINESS_UNIT_NOT_FOUND');
    if (pg.constraint?.includes('crm_opportunity')) return new AppointmentError('APPOINTMENT_OPPORTUNITY_NOT_FOUND');
  }
  if (pg.code === '23514') return new AppointmentError('APPOINTMENT_INVALID');
  return null;
}
