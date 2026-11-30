import {
  fetchWithTimeout,
  getCachedPublicApiResult,
  setCachedPublicApiResult,
} from "@/lib/publicApiCache";
import type { RateInfo } from "@/types/publicApis";

const TTL_MIN = 60 * 24; // 1 dia

// Banco Central — Sistema Gerenciador de Séries Temporais (SGS).
// CORS público para JSON. Códigos comuns: 11 = Selic diária, 4189 = Selic meta anual,
// 433 = IPCA mensal, 12 = CDI diária.
const SGS_BASE = "https://api.bcb.gov.br/dados/serie/bcdata.sgs";

const SERIES = {
  selicMeta: { code: 4189, name: "Selic meta anual", unit: "% a.a." },
  selicDiaria: { code: 11, name: "Selic diária", unit: "% a.d." },
  ipca: { code: 433, name: "IPCA mensal", unit: "% a.m." },
  cdi: { code: 12, name: "CDI diária", unit: "% a.d." },
} as const;

interface SgsRow {
  data: string; // dd/MM/yyyy
  valor: string;
}

function ddmmyyyyToIso(s: string): string {
  const [d, m, y] = s.split("/");
  return `${y}-${m}-${d}`;
}

export async function getBcbSeries(
  seriesCode: number,
  name = `Série ${seriesCode}`,
  unit?: string,
): Promise<RateInfo | null> {
  const cacheKey = `rate:${seriesCode}`;
  const cached = getCachedPublicApiResult<RateInfo>(cacheKey);
  if (cached) return cached;

  const url = `${SGS_BASE}.${seriesCode}/dados/ultimos/1?formato=json`;
  const res = await fetchWithTimeout(url, {}, 7000);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => null)) as SgsRow[] | null;
  if (!data || data.length === 0) return null;
  const last = data[data.length - 1];
  const result: RateInfo = {
    code: seriesCode,
    name,
    value: Number(last.valor.replace(",", ".")),
    date: ddmmyyyyToIso(last.data),
    unit,
  };
  setCachedPublicApiResult(cacheKey, result, TTL_MIN);
  return result;
}

export function getSelic(): Promise<RateInfo | null> {
  return getBcbSeries(SERIES.selicMeta.code, SERIES.selicMeta.name, SERIES.selicMeta.unit);
}

export function getIpca(): Promise<RateInfo | null> {
  return getBcbSeries(SERIES.ipca.code, SERIES.ipca.name, SERIES.ipca.unit);
}

export function getCdi(): Promise<RateInfo | null> {
  return getBcbSeries(SERIES.cdi.code, SERIES.cdi.name, SERIES.cdi.unit);
}
