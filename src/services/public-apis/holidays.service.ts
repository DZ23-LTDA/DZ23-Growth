import { api } from "@/lib/api";
import { getCachedPublicApiResult, setCachedPublicApiResult } from "@/lib/publicApiCache";
import type { HolidayInfo } from "@/types/publicApis";

/**
 * Feriados nacionais (F1-FIX6 item 1). O navegador não fala mais com a BrasilAPI (isso expunha o
 * IP do cliente a um provedor externo): chama `GET /api/lookups/holidays/:year` no backend, que
 * consulta o provedor com prazo, limite de tamanho e cache por ano. Falha aqui nunca trava a
 * agenda: ela segue sem os feriados.
 */
const TTL_MIN = 60 * 24;
const UNAVAILABLE = "Não foi possível carregar os feriados agora.";

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

export async function listHolidays(year: number): Promise<HolidayInfo[]> {
  const safeYear = Number.isFinite(year) ? Math.trunc(year) : new Date().getFullYear();
  const cacheKey = `holidays:${safeYear}`;
  const cached = getCachedPublicApiResult<HolidayInfo[]>(cacheKey);
  if (cached) return cached;

  let response: ApiEnvelope<HolidayInfo[]>;
  try {
    response = await api.get<ApiEnvelope<HolidayInfo[]>>(`/api/lookups/holidays/${safeYear}`, {
      retry: false,
      // Sem feriados a agenda continua: a falha não abre a tela de erro global.
      skipGlobalErrorHandler: true,
    });
  } catch {
    throw new Error(UNAVAILABLE);
  }
  const data = response?.data;
  if (!Array.isArray(data)) throw new Error(UNAVAILABLE);
  setCachedPublicApiResult(cacheKey, data, TTL_MIN);
  return data;
}

export function isHoliday(date: Date, holidays: HolidayInfo[]): HolidayInfo | undefined {
  const iso = date.toISOString().slice(0, 10);
  return holidays.find((h) => h.date === iso);
}

export function nextBusinessDay(date: Date, holidays: HolidayInfo[]): Date {
  const d = new Date(date);
  for (let i = 0; i < 30; i++) {
    const day = d.getDay();
    if (day !== 0 && day !== 6 && !isHoliday(d, holidays)) return d;
    d.setDate(d.getDate() + 1);
  }
  return d;
}
