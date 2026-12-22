import { BusinessDateError, businessDateOf, zonedInstant } from '../../../../shared/src/business-date.js';

/**
 * F6-E1 (REQ-F6-018, REQ-F6-020; ADR-0009 §2.9, decisões 5 e 6): as ocorrências de um envio agendado no fuso dele. Funções
 * puras; o relógio vem de quem chama. A chave é a data e a hora LOCAIS (`AAAA-MM-DDTHH:MM`), a mesma do banco.
 */
export type ScheduleFrequency = 'diaria' | 'semanal' | 'mensal';

export interface ScheduleRule {
  frequency: ScheduleFrequency;
  /** 1 (segunda) a 7 (domingo); só na semanal. */
  weekday: number | null;
  /** 1 a 28; só na mensal. */
  monthDay: number | null;
  /** `HH:MM` local. */
  localTime: string;
}

export interface Occurrence {
  key: string;
  at: Date;
}

const KEY = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/u;
const DAY_MS = 86_400_000;

/** O instante de uma chave de ocorrência no fuso dado; chave fora do formato lança. */
export function occurrenceInstant(key: string, timeZone: string): Date {
  const match = KEY.exec(key);
  if (!match) throw new BusinessDateError('BUSINESS_DATE_INVALID');
  return zonedInstant(match[1]!, Number(match[2]) * 60 + Number(match[3]), timeZone);
}

function matches(rule: ScheduleRule, day: Date): boolean {
  if (rule.frequency === 'diaria') return true;
  if (rule.frequency === 'semanal') return (day.getUTCDay() || 7) === rule.weekday;
  return day.getUTCDate() === rule.monthDay;
}

/** As ocorrências estritamente depois de `after`, em ordem, sem fim (quem usa decide quando parar). */
function* occurrencesAfter(rule: ScheduleRule, after: Date, timeZone: string): Generator<Occurrence, never> {
  // Aritmética de data civil em UTC: o fuso do servidor não muda nada.
  for (let day = Date.parse(`${businessDateOf(after, timeZone)}T00:00:00Z`); ; day += DAY_MS) {
    const date = new Date(day);
    if (!matches(rule, date)) continue;
    const key = `${date.toISOString().slice(0, 10)}T${rule.localTime}`;
    const at = occurrenceInstant(key, timeZone);
    if (at.getTime() > after.getTime()) yield { key, at };
  }
}

/** As próximas `n` ocorrências depois de `after`. */
export function nextOccurrences(rule: ScheduleRule, after: Date, timeZone: string, n: number): Occurrence[] {
  const found: Occurrence[] = [];
  if (n < 1) return found;
  for (const occurrence of occurrencesAfter(rule, after, timeZone)) {
    found.push(occurrence);
    if (found.length >= n) break;
  }
  return found;
}

/**
 * As ocorrências vencidas depois da última tratada (chave ou instante) até `now`: só a MAIS RECENTE é enviada; as anteriores
 * são "ocorrência perdida" (o worker ficou parado; nada de rajada de e-mails velhos).
 */
export function dueOccurrences(rule: ScheduleRule & { timeZone: string }, lastHandled: string | Date, now: Date): { send: Occurrence | null; missed: Occurrence[] } {
  const after = typeof lastHandled === 'string' ? occurrenceInstant(lastHandled, rule.timeZone) : lastHandled;
  const due: Occurrence[] = [];
  for (const occurrence of occurrencesAfter(rule, after, rule.timeZone)) {
    if (occurrence.at.getTime() > now.getTime()) break;
    due.push(occurrence);
  }
  return { send: due.pop() ?? null, missed: due };
}
