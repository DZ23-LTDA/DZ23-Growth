import {
  fetchWithTimeout,
  getCachedPublicApiResult,
  setCachedPublicApiResult,
} from "@/lib/publicApiCache";
import type { AddressLookupResult } from "@/types/publicApis";

const TTL_MIN = 60 * 24 * 30; // 30 dias

export function sanitizeCep(cep: string): string {
  return (cep || "").replace(/\D/g, "");
}

interface ViaCepResp {
  cep?: string;
  logradouro?: string;
  bairro?: string;
  localidade?: string;
  uf?: string;
  ibge?: string;
  erro?: boolean;
}

interface BrasilApiCepResp {
  cep?: string;
  state?: string;
  city?: string;
  neighborhood?: string;
  street?: string;
}

async function fromViaCep(cep: string): Promise<AddressLookupResult | null> {
  const res = await fetchWithTimeout(`https://viacep.com.br/ws/${cep}/json/`);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => null)) as ViaCepResp | null;
  if (!data || data.erro) return null;
  return {
    cep,
    street: data.logradouro ?? "",
    neighborhood: data.bairro ?? "",
    city: data.localidade ?? "",
    state: data.uf ?? "",
    ibgeCode: data.ibge,
    provider: "viacep",
  };
}

async function fromBrasilApi(cep: string): Promise<AddressLookupResult | null> {
  const res = await fetchWithTimeout(`https://brasilapi.com.br/api/cep/v2/${cep}`);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => null)) as BrasilApiCepResp | null;
  if (!data) return null;
  return {
    cep,
    street: data.street ?? "",
    neighborhood: data.neighborhood ?? "",
    city: data.city ?? "",
    state: data.state ?? "",
    provider: "brasilapi",
  };
}

async function fromOpenCep(cep: string): Promise<AddressLookupResult | null> {
  const res = await fetchWithTimeout(`https://opencep.com/v1/${cep}`);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => null)) as ViaCepResp | null;
  if (!data) return null;
  return {
    cep,
    street: data.logradouro ?? "",
    neighborhood: data.bairro ?? "",
    city: data.localidade ?? "",
    state: data.uf ?? "",
    ibgeCode: data.ibge,
    provider: "opencep",
  };
}

export async function lookupCep(rawCep: string): Promise<AddressLookupResult> {
  const cep = sanitizeCep(rawCep);
  if (cep.length !== 8) throw new Error("CEP inválido. Informe 8 dígitos.");

  const cacheKey = `cep:${cep}`;
  const cached = getCachedPublicApiResult<AddressLookupResult>(cacheKey);
  if (cached) return { ...cached, provider: "cache" };

  const providers = [fromViaCep, fromBrasilApi, fromOpenCep];
  for (const fn of providers) {
    try {
      const result = await fn(cep);
      if (result) {
        setCachedPublicApiResult(cacheKey, result, TTL_MIN);
        return result;
      }
    } catch {
      // try next
    }
  }
  throw new Error("Não foi possível consultar o CEP agora. Preencha manualmente.");
}
