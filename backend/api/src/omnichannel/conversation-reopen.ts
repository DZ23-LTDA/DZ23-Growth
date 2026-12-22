import { addBusinessMinutes } from '../inbox/inbox-sla.js';

import type { BusinessWindow } from '../inbox/index.js';

export type ReopenTrigger = 'inbound_message' | 'outbound_started';
export type QueueSchedule = { timezone: string; windows: BusinessWindow[]; holidays: string[] };

type Deadlines = {
  createdAt: Date;
  firstResponseDueAt?: Date | null;
  firstRespondedAt?: Date | null;
  resolutionDueAt?: Date | null;
  resolvedAt?: Date | null;
  assigneeActorId?: string | null;
};

export type ReopenPlan = {
  firstResponseDueAt: Date | null;
  resolutionDueAt: Date | null;
  assigneeActorId: string | null;
  metadata: Record<string, unknown>;
};

/** Fila sem horário cadastrado: o prazo corre o tempo todo. */
const ALWAYS_OPEN: BusinessWindow[] = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '00:00', closesAt: '24:00' }));

/**
 * F7-A2 (R-F7-20): conversa reaberta não volta já atrasada. O prazo recomeça na mensagem nova, no
 * horário de atendimento da fila; o prazo anterior vai para a trilha.
 *
 * O número de minutos do prazo não é guardado em lugar nenhum: na primeira reabertura ele é contado
 * do prazo antigo (minutos de atendimento entre a criação e o vencimento) e fica na trilha, de onde
 * as próximas reaberturas o leem. Conversa que nunca teve prazo continua sem prazo.
 */
export function planReopen(input: {
  conversation: Deadlines;
  schedule: QueueSchedule;
  /** Metadados da última reabertura desta conversa, se houver. */
  lastReopen?: Record<string, unknown>;
  keepAssignee: boolean;
  trigger: ReopenTrigger;
  startsAt: Date;
  receivedAt: Date;
}): ReopenPlan {
  const { conversation, lastReopen } = input;
  const schedule = { ...input.schedule, windows: input.schedule.windows.length > 0 ? input.schedule.windows.map(shortTimes) : ALWAYS_OPEN };
  const restart = (previousDue: Date | null | undefined, key: 'firstResponseMinutes' | 'resolutionMinutes') => {
    if (!previousDue) return undefined;
    const stored = lastReopen?.[key];
    const minutes = typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 ? stored : businessMinutesBetween(conversation.createdAt, previousDue, schedule);
    const due = addBusinessMinutes({ ...schedule, start: input.startsAt, minutes });
    // Aviso que chegou com atraso: contar da hora da mensagem já nasceria vencido.
    return { minutes, dueAt: due > input.receivedAt ? due : addBusinessMinutes({ ...schedule, start: input.receivedAt, minutes }) };
  };
  const first = restart(conversation.firstResponseDueAt, 'firstResponseMinutes');
  const resolution = restart(conversation.resolutionDueAt, 'resolutionMinutes');
  const released = conversation.assigneeActorId && !input.keepAssignee ? conversation.assigneeActorId : undefined;
  return {
    firstResponseDueAt: first?.dueAt ?? null,
    resolutionDueAt: resolution?.dueAt ?? null,
    assigneeActorId: released ? null : conversation.assigneeActorId ?? null,
    metadata: {
      fromStatus: 'resolved', toStatus: 'open', trigger: input.trigger,
      ...(conversation.resolvedAt ? { previousResolvedAt: conversation.resolvedAt.toISOString() } : {}),
      ...(conversation.firstRespondedAt ? { previousFirstRespondedAt: conversation.firstRespondedAt.toISOString() } : {}),
      ...(first ? { previousFirstResponseDueAt: conversation.firstResponseDueAt!.toISOString(), firstResponseDueAt: first.dueAt.toISOString(), firstResponseMinutes: first.minutes } : {}),
      ...(resolution ? { previousResolutionDueAt: conversation.resolutionDueAt!.toISOString(), resolutionDueAt: resolution.dueAt.toISOString(), resolutionMinutes: resolution.minutes } : {}),
      ...(released ? { fromAssigneeActorId: released, toAssigneeActorId: null } : {}),
    },
  };
}

/** O banco devolve `time` com segundos; o cálculo do prazo usa HH:MM. */
function shortTimes(window: BusinessWindow): BusinessWindow {
  return { weekday: window.weekday, opensAt: window.opensAt.slice(0, 5), closesAt: window.closesAt.slice(0, 5) };
}

/** Inverso de addBusinessMinutes, com a mesma contagem minuto a minuto. */
function businessMinutesBetween(start: Date, end: Date, schedule: QueueSchedule): number {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const holidays = new Set(schedule.holidays);
  let minutes = 0;
  for (let at = start.getTime(); at < end.getTime(); at += 60_000) {
    const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    const clock = `${parts.hour}:${parts.minute}`;
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (!holidays.has(date) && schedule.windows.some((item) => item.weekday === weekday && clock >= item.opensAt && clock < item.closesAt)) minutes += 1;
  }
  return minutes;
}
