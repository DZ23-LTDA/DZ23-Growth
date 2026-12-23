/**
 * F5-E6 — cliente da agenda tipada (`/api/appointments*`, F5-E2): agendamentos do período, horários livres, criar, remarcar,
 * mudar o estado, expediente e folgas do profissional. Os nomes dos profissionais vêm da rota da própria agenda,
 * `GET /api/appointments/professionals` (id e nome dos membros ativos da empresa, sem e-mail; decisão `calendar.view` — F5-O8,
 * P-E6-a: um perfil só de agenda não depende mais da permissão das ordens de serviço).
 *
 * Só HTTP e formato: quem decide horário livre, conflito e expediente é o servidor (e, no fim, o banco). A tela nunca inventa
 * um horário: ela só oferece os `slots` que o servidor devolveu. 
 * FUSO-3: o compromisso é um INSTANTE; a tela o escreve no fuso da EMPRESA (quem chama passa o fuso), nunca no do computador.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { dayIn, formatInstant, isoToLocalInput, localInputToIso, startOfDayIn, type InstantZone } from "@/lib/instante";
import { FUSO_PADRAO } from "@/lib/date-br";

export const APPOINTMENT_STATUSES = ["agendado", "confirmado", "concluido", "cancelado", "faltou"] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export const APPOINTMENT_TYPES = ["reuniao", "demo", "ligacao", "visita", "servico", "outro"] as const;
export type AppointmentType = (typeof APPOINTMENT_TYPES)[number];

/** Estados que ocupam o horário (os únicos que dá para remarcar). */
export const BLOCKING_STATUSES: readonly AppointmentStatus[] = ["agendado", "confirmado"];

export const STATUS_LABELS: Record<AppointmentStatus, string> = {
  agendado: "Agendado",
  confirmado: "Confirmado",
  concluido: "Concluído",
  cancelado: "Cancelado",
  faltou: "Não compareceu",
};

export const TYPE_LABELS: Record<AppointmentType, string> = {
  reuniao: "Reunião",
  demo: "Demonstração",
  ligacao: "Ligação",
  visita: "Visita",
  servico: "Serviço",
  outro: "Outro",
};

export interface Appointment {
  id: string;
  professionalMemberId: string;
  customerPartyId: string | null;
  serviceOrderId: string | null;
  businessUnitId: string | null;
  startsAt: string;
  endsAt: string;
  durationMin: number;
  status: AppointmentStatus;
  type: AppointmentType;
  title: string;
  notes: string | null;
  /** Oportunidade do funil criada a partir deste agendamento (F5-O8, P-E6-b); `null` sem vínculo. */
  opportunityId: string | null;
  outsideWorkingHours: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AppointmentResult {
  appointment: Appointment;
  replayed: boolean;
}

export interface AvailabilitySlot {
  startsAt: string;
  endsAt: string;
}

export interface Availability {
  professionalMemberId: string;
  date: string;
  /** Fuso do expediente do profissional; `null` se o servidor não disse. */
  timeZone: string | null;
  durationMin: number;
  workingHoursConfigured: boolean;
  slots: AvailabilitySlot[];
}

export interface WorkingInterval {
  /** 0 = domingo … 6 = sábado. */
  weekday: number;
  /** Minuto do dia (hora local do fuso do expediente). */
  startMinute: number;
  endMinute: number;
}

export interface WorkingHours {
  professionalMemberId: string;
  timeZone: string;
  configured: boolean;
  intervals: WorkingInterval[];
}

export interface TimeOff {
  id: string;
  professionalMemberId: string;
  startsAt: string;
  endsAt: string;
  reason: string | null;
}

export interface Professional {
  id: string;
  name: string;
}

export interface CreateAppointmentBody {
  professionalMemberId: string;
  customerPartyId?: string | null;
  startsAt: string;
  durationMin: number;
  type: AppointmentType;
  title: string;
  notes?: string | null;
  serviceOrderId?: string | null;
  allowOutsideHours?: boolean;
}

export interface RescheduleBody {
  startsAt: string;
  durationMin: number;
  expectedVersion: number;
  allowOutsideHours?: boolean;
  idempotencyKey: string;
}

/** Endereços: a agenda, e Configurações › Agenda (expediente e folgas; a junção liga a rota). */
export const AGENDA_PATH = "/dashboard/agenda";
export const AGENDA_SETTINGS_PATH = "/dashboard/configuracoes/agenda";
export const TEAM_SETTINGS_PATH = "/dashboard/configuracoes?section=equipe";
/** A OS ligada ao agendamento abre na tela das ordens de serviço (F5-E5). */
export const serviceOrderPath = (id: string): string => `/dashboard/ordens-de-servico/${encodeURIComponent(id)}`;
/** A oportunidade ligada ao agendamento abre no funil (`?registro=`, F1-G1). */
export const opportunityPath = (id: string): string => `/dashboard/funil?${new URLSearchParams({ registro: id }).toString()}`;

const enc = encodeURIComponent;
const QUIET = { skipGlobalErrorHandler: true } as const;

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

/* ------------------------------------------------------------------------------------------------
 * Datas no fuso da empresa
 * ---------------------------------------------------------------------------------------------- */

const WEEKDAY_SHORT = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"] as const;
export const WEEKDAY_NAMES = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"] as const;

/** AAAA-MM-DD + n dias (conta de calendário, sem fuso). */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Dia da semana (0 = domingo) de uma data AAAA-MM-DD. */
export function weekdayOf(date: string): number {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Os 7 dias da semana (domingo a sábado) que contêm a data. */
export function weekOf(date: string): string[] {
  const sunday = addDays(date, -weekdayOf(date));
  return Array.from({ length: 7 }, (_, index) => addDays(sunday, index));
}

/** Meia-noite do dia, no fuso da empresa, como instante ISO (o limite do período pedido ao servidor). */
export const startOfDayIso = startOfDayIn;

/** "15/12/2026". */
export function dateBr(date: string): string {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

/** "ter, 15/12". */
export function dayLabel(date: string): string {
  const [, month, day] = date.split("-");
  return `${WEEKDAY_SHORT[weekdayOf(date)]}, ${day}/${month}`;
}

/** "Terça-feira, 15/12/2026". */
export function longDayLabel(date: string): string {
  return `${WEEKDAY_NAMES[weekdayOf(date)]}, ${dateBr(date)}`;
}

/** Instante → "09:00" no fuso da empresa. */
export const timeBr = (iso: string, zone: InstantZone): string => formatInstant(iso, zone, "hora");

/** Instante → dia (AAAA-MM-DD) no fuso da empresa. */
export const dayOf = dayIn;

/**
 * A mesma faixa de horário no relógio de Brasília, só quando ela é DIFERENTE da mostrada (empresa em Noronha, Manaus, Acre…). Até a FUSO-3
 * a agenda mostrava Brasília: a hora que a pessoa (e talvez o cliente) anotou continua na tela, com o nome dela.
 */
export function brasiliaRange(startsAt: string, endsAt: string, zone: InstantZone): string | null {
  if (zone === null || timeBr(startsAt, zone) === timeBr(startsAt, FUSO_PADRAO)) return null;
  const otherDay = dayOf(startsAt, zone) === dayOf(startsAt, FUSO_PADRAO) ? "" : ` de ${dateBr(dayOf(startsAt, FUSO_PADRAO))}`;
  return `${timeBr(startsAt, FUSO_PADRAO)} às ${timeBr(endsAt, FUSO_PADRAO)}${otherDay}`;
}
/** Minuto do dia → "08:30". */
export function minuteToTime(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** "08:30" → 510; `null` se não for uma hora válida (24:00 vale como fim do dia). */
export function timeToMinute(text: string): number | null {
  const match = /^(\d{2}):(\d{2})$/u.exec(text.trim());
  if (!match) return null;
  const minute = Number(match[1]) * 60 + Number(match[2]);
  if (Number(match[2]) > 59 || minute > 1440) return null;
  return minute;
}

/** `datetime-local` lido no fuso da empresa → instante ISO, e o caminho de volta (o formatador único, `src/lib/instante.ts`). */
export const brLocalToIso = localInputToIso;
export const isoToBrLocal = isoToLocalInput;
/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export interface AppointmentErrorInfo {
  message: string;
  serverCode: string | null;
  httpStatus: number | null;
  forbidden: boolean;
  /** O pedido pode ter chegado (rede ou 5xx): repetir com a MESMA chave é seguro. */
  uncertain: boolean;
  /** Horário ocupado (409 APPOINTMENT_PROFESSIONAL_CONFLICT): o horário que conflita, quando o servidor disse. */
  conflict: { startsAt: string; endsAt: string } | null;
  isConflict: boolean;
  outsideHours: boolean;
  stale: boolean;
}

const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";

export function appointmentErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes."): AppointmentErrorInfo {
  const failure = ApiError.from(error);
  const details = failure.details ?? {};
  const serverCode = typeof details.serverCode === "string" ? details.serverCode : null;
  const status = failure.httpStatus ?? null;
  const network = failure.code === "network" || failure.code === "timeout" || status === 0;
  const raw = details.conflictsWith as { startsAt?: unknown; endsAt?: unknown } | null | undefined;
  const conflict = raw && typeof raw.startsAt === "string" && typeof raw.endsAt === "string" ? { startsAt: raw.startsAt, endsAt: raw.endsAt } : null;
  return {
    message: network ? NETWORK_DOWN : failure.message?.trim() || fallback,
    serverCode,
    httpStatus: status,
    forbidden: status === 403 || failure.code === "forbidden",
    uncertain: network || (status !== null && status >= 500),
    conflict,
    isConflict: serverCode === "APPOINTMENT_PROFESSIONAL_CONFLICT",
    outsideHours: serverCode === "APPOINTMENT_OUTSIDE_WORKING_HOURS",
    stale: serverCode === "APPOINTMENT_CONCURRENT_UPDATE",
  };
}

/**
 * Conflito do servidor dito com o nome de quem já está ocupado: "Lucas Pereira já tem atendimento das 09:00 às 10:00".
 * Horário da empresa; se o atendimento termina em outro dia, a data vai junto.
 */
export function conflictText(name: string, conflict: { startsAt: string; endsAt: string } | null, zone: InstantZone): string {
  if (!conflict) return `${name} já tem atendimento neste horário.`;
  const sameDay = dayOf(conflict.startsAt, zone) === dayOf(conflict.endsAt, zone);
  const until = sameDay ? timeBr(conflict.endsAt, zone) : `${dateBr(dayOf(conflict.endsAt, zone))} ${timeBr(conflict.endsAt, zone)}`;
  return `${name} já tem atendimento das ${timeBr(conflict.startsAt, zone)} às ${until}.`;
}

/* ------------------------------------------------------------------------------------------------
 * Chamadas
 * ---------------------------------------------------------------------------------------------- */

export async function listAppointments(params: { from: string; to: string; professionalMemberId?: string }): Promise<Appointment[]> {
  const query: Record<string, string> = { from: params.from, to: params.to };
  if (params.professionalMemberId) query.professionalMemberId = params.professionalMemberId;
  const data = unwrap<{ appointments?: Appointment[] }>(await api.get("/api/appointments", { query, ...QUIET }));
  return Array.isArray(data?.appointments) ? data.appointments : [];
}

/** Um agendamento pelo id (abre o `?registro=` fora do período carregado). 404 igual para inexistente, de outra empresa ou alheio. */
export async function getAppointment(id: string): Promise<Appointment> {
  return unwrap<{ appointment: Appointment }>(await api.get(`/api/appointments/${enc(id)}`, QUIET)).appointment;
}

export async function getAvailability(params: { professionalMemberId: string; date: string; durationMin: number }): Promise<Availability> {
  const query = { professionalMemberId: params.professionalMemberId, date: params.date, durationMin: String(params.durationMin) };
  const data = unwrap<{ availability?: Partial<Availability> }>(await api.get("/api/appointments/availability", { query, ...QUIET }));
  const availability = data?.availability;
  return {
    professionalMemberId: availability?.professionalMemberId ?? params.professionalMemberId,
    date: availability?.date ?? params.date,
    timeZone: availability?.timeZone ?? null,
    durationMin: availability?.durationMin ?? params.durationMin,
    workingHoursConfigured: availability?.workingHoursConfigured === true,
    slots: Array.isArray(availability?.slots) ? availability.slots : [],
  };
}

export async function createAppointment(body: CreateAppointmentBody, idempotencyKey: string): Promise<AppointmentResult> {
  return unwrap<AppointmentResult>(await api.post("/api/appointments", { ...body, idempotencyKey }, { idempotencyKey, ...QUIET }));
}

export async function rescheduleAppointment(id: string, body: RescheduleBody): Promise<AppointmentResult> {
  return unwrap<AppointmentResult>(await api.post(`/api/appointments/${enc(id)}/reschedule`, body, { idempotencyKey: body.idempotencyKey, ...QUIET }));
}

export async function setAppointmentStatus(id: string, body: { status: AppointmentStatus; expectedVersion: number; idempotencyKey: string }): Promise<AppointmentResult> {
  return unwrap<AppointmentResult>(await api.post(`/api/appointments/${enc(id)}/status`, body, { idempotencyKey: body.idempotencyKey, ...QUIET }));
}

/**
 * Liga a oportunidade criada no funil ao agendamento (`calendar.edit`, com a versão e a chave). A mesma oportunidade repetida é o
 * mesmo resultado; outra é 409 `APPOINTMENT_OPPORTUNITY_LINKED`.
 */
export async function linkAppointmentOpportunity(id: string, body: { opportunityId: string; expectedVersion: number; idempotencyKey: string }): Promise<AppointmentResult> {
  return unwrap<AppointmentResult>(await api.post(`/api/appointments/${enc(id)}/opportunity`, body, { idempotencyKey: body.idempotencyKey, ...QUIET }));
}

export async function getWorkingHours(memberId: string): Promise<WorkingHours> {
  const data = unwrap<{ workingHours?: Partial<WorkingHours> }>(await api.get(`/api/appointments/professionals/${enc(memberId)}/working-hours`, QUIET));
  const hours = data?.workingHours;
  return {
    professionalMemberId: hours?.professionalMemberId ?? memberId,
    timeZone: hours?.timeZone ?? "",
    configured: hours?.configured === true,
    intervals: Array.isArray(hours?.intervals) ? hours.intervals : [],
  };
}

export async function setWorkingHours(memberId: string, body: { timeZone?: string | null; intervals: WorkingInterval[] }): Promise<WorkingHours> {
  return unwrap<{ workingHours: WorkingHours }>(await api.put(`/api/appointments/professionals/${enc(memberId)}/working-hours`, body, QUIET)).workingHours;
}

export async function listTimeOff(memberId: string, range: { from: string; to: string }): Promise<TimeOff[]> {
  const data = unwrap<{ timeOff?: TimeOff[] }>(await api.get(`/api/appointments/professionals/${enc(memberId)}/time-off`, { query: range, ...QUIET }));
  return Array.isArray(data?.timeOff) ? data.timeOff : [];
}

export async function addTimeOff(memberId: string, body: { startsAt: string; endsAt: string; reason?: string | null; idempotencyKey: string }): Promise<TimeOff> {
  return unwrap<{ timeOff: TimeOff }>(await api.post(`/api/appointments/professionals/${enc(memberId)}/time-off`, body, { idempotencyKey: body.idempotencyKey, ...QUIET })).timeOff;
}

export async function removeTimeOff(id: string): Promise<void> {
  await api.delete(`/api/appointments/time-off/${enc(id)}`, QUIET);
}

/** Profissionais (id e nome) da rota da própria agenda (`calendar.view`), por nome e id. */
export async function listProfessionals(): Promise<Professional[]> {
  const data = unwrap<{ items?: Professional[] }>(await api.get("/api/appointments/professionals", QUIET));
  return Array.isArray(data?.items) ? data.items : [];
}
