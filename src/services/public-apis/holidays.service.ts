import {
  fetchWithTimeout,
  getCachedPublicApiResult,
  setCachedPublicApiResult,
} from "@/lib/publicApiCache";
import type { HolidayInfo } from "@/types/publicApis";

const TTL_MIN = 60 * 24 * 365;

export async function listHolidays(year: number): Promise<HolidayInfo[]> {
  const safeYear = Number.isFinite(year) ? Math.trunc(year) : new Date().getFullYear();
  const cacheKey = `holidays:${safeYear}`;
  const cached = getCachedPublicApiResult<HolidayInfo[]>(cacheKey);
  if (cached) return cached;

  const res = await fetchWithTimeout(`https://brasilapi.com.br/api/feriados/v1/${safeYear}`);
  if (!res || !res.ok) throw new Error("Não foi possível carregar feriados.");
  const data = (await res.json().catch(() => null)) as HolidayInfo[] | null;
  if (!data) throw new Error("Resposta inválida da API de feriados.");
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
