// Cotacoes — AwesomeAPI (gratuita, sem chave). Sem cotacao hardcoded.
import { fetchWithTimeout, getCachedPublicApiResult, setCachedPublicApiResult } from "@/lib/publicApiCache";
import type { CurrencyRate } from "@/types/publicApis";

const TTL_MIN = 60 * 24;

const DEFAULTS = ["USD", "EUR", "GBP", "ARS"];

export async function fetchCurrencyRates(codes: string[] = DEFAULTS): Promise<CurrencyRate[]> {
  const pairs = codes.map((c) => `${c}-BRL`).join(",");
  const key = `currency:${pairs}`;
  const cached = getCachedPublicApiResult<CurrencyRate[]>(key);
  if (cached) return cached;

  const res = await fetchWithTimeout(`https://economia.awesomeapi.com.br/last/${pairs}`);
  if (!res?.ok) return [];

  const json = (await res.json()) as Record<
    string,
    { code: string; name: string; bid: string; ask: string; create_date: string }
  >;
  const out: CurrencyRate[] = Object.values(json).map((r) => ({
    code: r.code,
    name: r.name,
    bid: Number(r.bid),
    ask: Number(r.ask),
    date: r.create_date,
    provider: "awesomeapi" as const,
  }));
  setCachedPublicApiResult(key, out, TTL_MIN);
  return out;
}
