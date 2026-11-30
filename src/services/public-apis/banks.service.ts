import {
  fetchWithTimeout,
  getCachedPublicApiResult,
  setCachedPublicApiResult,
} from "@/lib/publicApiCache";
import type { BankInfo } from "@/types/publicApis";

const TTL_MIN = 60 * 24 * 30; // 30 dias
const CACHE_KEY = "banks:all";

interface BrasilApiBank {
  ispb: string;
  name: string;
  code: number | null;
  fullName: string;
}

export async function listBanks(): Promise<BankInfo[]> {
  const cached = getCachedPublicApiResult<BankInfo[]>(CACHE_KEY);
  if (cached && cached.length > 0) return cached;

  const res = await fetchWithTimeout("https://brasilapi.com.br/api/banks/v1");
  if (!res || !res.ok) {
    if (cached) return cached;
    throw new Error("Não foi possível listar os bancos.");
  }
  const data = (await res.json().catch(() => null)) as BrasilApiBank[] | null;
  if (!data) throw new Error("Resposta inválida da API de bancos.");
  const list = data.filter((b) => b.name).sort((a, b) => a.name.localeCompare(b.name));
  setCachedPublicApiResult(CACHE_KEY, list, TTL_MIN);
  return list;
}

export async function searchBanks(query: string): Promise<BankInfo[]> {
  const q = (query || "").trim().toLowerCase();
  const all = await listBanks();
  if (!q) return all;
  return all.filter(
    (b) =>
      b.name.toLowerCase().includes(q) ||
      b.fullName?.toLowerCase().includes(q) ||
      String(b.code ?? "").includes(q),
  );
}
