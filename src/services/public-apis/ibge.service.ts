// IBGE (estados e municípios) — gratuita, sem chave
import { fetchWithTimeout, getCachedPublicApiResult, setCachedPublicApiResult } from "@/lib/publicApiCache";
import type { IbgeState, IbgeCity } from "@/types/publicApis";

const TTL_MIN = 60 * 24 * 365;

export async function listStates(): Promise<IbgeState[]> {
  const key = "ibge:states";
  const cached = getCachedPublicApiResult<IbgeState[]>(key);
  if (cached) return cached;
  const res = await fetchWithTimeout("https://servicodados.ibge.gov.br/api/v1/localidades/estados?orderBy=nome");
  if (!res?.ok) return [];
  const data = (await res.json()) as Array<{ id: number; sigla: string; nome: string }>;
  const states = data.map((s) => ({ id: s.id, sigla: s.sigla, nome: s.nome }));
  setCachedPublicApiResult(key, states, TTL_MIN);
  return states;
}

export async function listCitiesByState(uf: string): Promise<IbgeCity[]> {
  const sigla = uf.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(sigla)) return [];
  const key = `ibge:cities:${sigla}`;
  const cached = getCachedPublicApiResult<IbgeCity[]>(key);
  if (cached) return cached;
  const res = await fetchWithTimeout(
    `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${sigla}/municipios`,
  );
  if (!res?.ok) return [];
  const data = (await res.json()) as Array<{ id: number; nome: string }>;
  const cities = data.map((c) => ({ id: c.id, nome: c.nome, uf: sigla }));
  setCachedPublicApiResult(key, cities, TTL_MIN);
  return cities;
}
