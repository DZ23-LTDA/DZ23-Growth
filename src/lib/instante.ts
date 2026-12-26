import { FUSO_PADRAO } from "@/lib/date-br";

import { localTimeOf, zonedInstant } from "../../backend/shared/src/business-date";

/**
 * FUSO-3: o formatador único de INSTANTE da tela (dia e hora de algo que aconteceu ou vai acontecer).
 *
 * O fuso é sempre passado por quem mostra: o da EMPRESA (`useCompanyZone`), o do ESTABELECIMENTO no documento fiscal, ou outro quando a
 * regra é outra. Nunca o do computador. Dia puro (`AAAA-MM-DD`: vencimento, emissão) não passa por fuso e não é instante.
 *
 * `null` = o fuso da empresa ainda não foi lido ou deu erro: a hora sai em Brasília e DIZ isso, em vez de parecer a hora local.
 */
export type InstantZone = string | null;

const ESTILOS = {
  /** "15/12/2026" */
  data: { day: "2-digit", month: "2-digit", year: "numeric" },
  /** "15/12/2026 09:00" */
  "data-hora": { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  /** "15/12/2026, 09:00" */
  curto: { dateStyle: "short", timeStyle: "short" },
  /** "15/12/2026, 09:00:00" */
  completo: { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" },
  /** "09:00" */
  hora: { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  /** "09:00:00" */
  "hora-segundos": { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" },
  /** "15/12, 09:00" */
  "dia-mes-hora": { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  /** "15 de dezembro de 2026" */
  extenso: { day: "2-digit", month: "long", year: "numeric" },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

export type InstantStyle = keyof typeof ESTILOS;

const formatadores = new Map<string, Intl.DateTimeFormat>();

function formatador(timeZone: string, style: InstantStyle): Intl.DateTimeFormat {
  const key = `${timeZone}|${style}`;
  let found = formatadores.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat("pt-BR", { ...ESTILOS[style], timeZone });
    formatadores.set(key, found);
  }
  return found;
}

export const BRASILIA_LABEL = "(horário de Brasília)";

/** Instante → texto no fuso dado. Vazio ou inválido → `empty` (traço). */
export function formatInstant(value: string | number | Date | null | undefined, zone: InstantZone, style: InstantStyle = "data-hora", empty = "—"): string {
  if (value === null || value === undefined || value === "") return empty;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return empty;
  const text = formatador(zone ?? FUSO_PADRAO, style).format(date);
  const clean = style === "data-hora" ? text.replace(",", "") : text;
  return zone === null ? `${clean} ${BRASILIA_LABEL}` : clean;
}

const DIA_PURO = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Campo que chega ora como dia puro ("2026-12-15"), ora como instante: o dia puro nunca passa por fuso. */
export function formatDayOrInstant(value: string | null | undefined, zone: InstantZone, style: InstantStyle = "data", empty = "—"): string {
  const pure = value ? DIA_PURO.exec(value) : null;
  return pure ? `${pure[3]}/${pure[2]}/${pure[1]}` : formatInstant(value, zone, style, empty);
}
/** Hora do dia (0 a 23) no fuso dado; sem fuso lido, a de Brasília. Só para o cumprimento da tela inicial. */
export const hourIn = (zone: InstantZone, at: Date = new Date()): number => localTimeOf(at, zone ?? FUSO_PADRAO).hour;

/** Dia (AAAA-MM-DD) do instante no fuso dado; sem fuso lido, o de Brasília. Só para agrupar e ordenar na tela, nunca para gravar. */
export const dayIn = (value: string, zone: InstantZone): string => localTimeOf(new Date(value), zone ?? FUSO_PADRAO).date;

/** Meia-noite do dia no fuso dado, como instante ISO (limite de período pedido ao servidor). */
export const startOfDayIn = (day: string, zone: InstantZone): string => zonedInstant(day, 0, zone ?? FUSO_PADRAO).toISOString();

const CAMPO = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/u;

/**
 * `datetime-local` ("2026-12-15T09:00") → instante ISO: a hora digitada é a do FUSO dado, não a do computador. `null` quando o texto não é
 * uma hora válida ou o fuso ainda não foi lido (sem fuso a hora não tem significado: não se grava chute).
 */
export function localInputToIso(value: string, zone: InstantZone): string | null {
  const match = CAMPO.exec(value.trim());
  if (!match || zone === null || Number(match[2]) > 23 || Number(match[3]) > 59) return null;
  try {
    return zonedInstant(match[1]!, Number(match[2]) * 60 + Number(match[3]), zone).toISOString();
  } catch {
    return null;
  }
}

/** Instante → valor de `datetime-local` no fuso dado; vazio se inválido ou sem fuso. */
export function isoToLocalInput(value: string, zone: InstantZone): string {
  const date = new Date(value);
  if (value === "" || zone === null || Number.isNaN(date.getTime())) return "";
  const local = localTimeOf(date, zone);
  return `${local.date}T${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
}