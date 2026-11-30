import {
  fetchWithTimeout,
  getCachedPublicApiResult,
  setCachedPublicApiResult,
} from "@/lib/publicApiCache";
import type { CnpjLookupResult } from "@/types/publicApis";

const TTL_MIN = 60 * 24 * 7; // 7 dias

export function sanitizeCnpj(cnpj: string): string {
  return (cnpj || "").replace(/\D/g, "");
}

interface BrasilApiCnpjResp {
  cnpj?: string;
  razao_social?: string;
  nome_fantasia?: string;
  descricao_situacao_cadastral?: string;
  data_inicio_atividade?: string;
  cnae_fiscal_descricao?: string;
  cnaes_secundarios?: { codigo: number; descricao: string }[];
  natureza_juridica?: string;
  email?: string;
  ddd_telefone_1?: string;
  logradouro?: string;
  numero?: string;
  complemento?: string;
  bairro?: string;
  municipio?: string;
  codigo_municipio_ibge?: number;
  uf?: string;
  cep?: string;
}

export async function lookupCnpj(rawCnpj: string): Promise<CnpjLookupResult> {
  const cnpj = sanitizeCnpj(rawCnpj);
  if (cnpj.length !== 14) throw new Error("CNPJ inválido. Informe 14 dígitos.");

  const cacheKey = `cnpj:${cnpj}`;
  const cached = getCachedPublicApiResult<CnpjLookupResult>(cacheKey);
  if (cached) return { ...cached, provider: "cache" };

  const res = await fetchWithTimeout(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {}, 9000);
  if (!res || !res.ok) {
    throw new Error("Não foi possível consultar o CNPJ agora. Preencha manualmente.");
  }
  const data = (await res.json().catch(() => null)) as BrasilApiCnpjResp | null;
  if (!data || !data.razao_social) {
    throw new Error("CNPJ não localizado. Preencha manualmente.");
  }

  const result: CnpjLookupResult = {
    cnpj,
    razaoSocial: data.razao_social,
    nomeFantasia: data.nome_fantasia || undefined,
    situacao: data.descricao_situacao_cadastral,
    abertura: data.data_inicio_atividade,
    atividadePrincipal: data.cnae_fiscal_descricao,
    atividadesSecundarias: data.cnaes_secundarios?.map((c) => c.descricao),
    naturezaJuridica: data.natureza_juridica,
    email: data.email,
    telefone: data.ddd_telefone_1,
    logradouro: data.logradouro,
    numero: data.numero,
    complemento: data.complemento,
    bairro: data.bairro,
    municipio: data.municipio,
    codigoMunicipioIbge: data.codigo_municipio_ibge ? String(data.codigo_municipio_ibge) : undefined,
    uf: data.uf,
    cep: data.cep,
    provider: "brasilapi",
  };
  setCachedPublicApiResult(cacheKey, result, TTL_MIN);
  return result;
}
