import {
  fetchWithTimeout,
  getCachedPublicApiResult,
  setCachedPublicApiResult,
} from "@/lib/publicApiCache";
import type { DddInfo } from "@/types/publicApis";

const TTL_MIN = 60 * 24 * 30;

interface BrasilApiDddResp {
  state?: string;
  cities?: string[];
}

export function sanitizeDdd(ddd: string): string {
  return (ddd || "").replace(/\D/g, "").slice(0, 2);
}

export async function lookupDdd(rawDdd: string): Promise<DddInfo> {
  const ddd = sanitizeDdd(rawDdd);
  if (ddd.length !== 2) throw new Error("DDD inválido.");
  const cacheKey = `ddd:${ddd}`;
  const cached = getCachedPublicApiResult<DddInfo>(cacheKey);
  if (cached) return cached;

  const res = await fetchWithTimeout(`https://brasilapi.com.br/api/ddd/v1/${ddd}`);
  if (!res || !res.ok) throw new Error("Não foi possível consultar o DDD.");
  const data = (await res.json().catch(() => null)) as BrasilApiDddResp | null;
  if (!data || !data.state) throw new Error("DDD não localizado.");
  const result: DddInfo = { ddd, state: data.state, cities: data.cities ?? [] };
  setCachedPublicApiResult(cacheKey, result, TTL_MIN);
  return result;
}

/** Extrai o DDD de um telefone brasileiro (ignorando +55 e parênteses). */
export function extractDddFromPhone(phone: string): string | null {
  const digits = (phone || "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const trimmed = digits.startsWith("55") && digits.length >= 12 ? digits.slice(2) : digits;
  return trimmed.slice(0, 2);
}
