import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { notifyUnauthorized } from "@/lib/http/authBridge";
import type { CnpjCnae, CnpjLookupResult, CnpjTaxRegimeHint } from "@/types/publicApis";
import type { BranchSuggestion } from "../../../backend/shared/src/business-branch";
import { normalizeCnpj } from "../../../backend/shared/src/cnpj";

/**
 * Consulta de CNPJ (F1-A3). O navegador não fala mais com a base pública: chama
 * `GET /api/lookups/cnpj/:cnpj` no backend, que valida, consulta, limita, guarda em cache e
 * devolve o CNAE com código e o ramo sugerido. Qualquer falha termina numa mensagem que diz a
 * próxima ação (preencher na mão) — a consulta nunca trava o cadastro.
 */

const MANUAL_FALLBACK = "Não foi possível consultar o CNPJ agora. Preencha os dados manualmente.";
// O backend desiste do provedor em 8 s; o navegador espera um pouco mais para receber a resposta 504.
const LOOKUP_TIMEOUT_MS = 12_000;

/** Tira a máscara e põe em maiúsculas, preservando as letras do CNPJ alfanumérico. */
export function sanitizeCnpj(cnpj: string): string {
  return (cnpj || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
}

interface CnpjLookupDto {
  cnpj: string;
  legalName: string;
  tradeName?: string;
  status?: string;
  openedAt?: string;
  cnaePrimary: CnpjCnae;
  cnaeSecondary: CnpjCnae[];
  legalNature?: string;
  taxRegimeHint: CnpjTaxRegimeHint;
  address: {
    street?: string;
    number?: string;
    complement?: string;
    district?: string;
    city?: string;
    cityIbge?: string;
    state?: string;
    postalCode?: string;
  };
  email?: string;
  phone?: string;
  branchSuggestion: BranchSuggestion | null;
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

export async function lookupCnpj(rawCnpj: string): Promise<CnpjLookupResult> {
  const cnpj = normalizeCnpj(rawCnpj ?? "");
  if (!cnpj) throw new Error("CNPJ inválido. Confira os 14 caracteres e tente de novo.");

  let response: ApiEnvelope<CnpjLookupDto>;
  try {
    response = await api.get<ApiEnvelope<CnpjLookupDto>>(`/api/lookups/cnpj/${encodeURIComponent(cnpj)}`, {
      retry: false,
      timeoutMs: LOOKUP_TIMEOUT_MS,
      // Falha da base pública não pode abrir a tela de erro global: o dono segue preenchendo na mão.
      skipGlobalErrorHandler: true,
    });
  } catch (error) {
    throw new Error(messageFor(error));
  }

  const data = response?.data;
  if (!data || typeof data.legalName !== "string" || !data.legalName) throw new Error(MANUAL_FALLBACK);
  return toLookupResult(data);
}

function messageFor(error: unknown): string {
  if (!(error instanceof ApiError)) return MANUAL_FALLBACK;
  if (error.code === "unauthorized") {
    notifyUnauthorized();
    return "Sua sessão terminou. Entre de novo para consultar o CNPJ.";
  }
  // As mensagens do backend para a consulta de CNPJ já trazem a próxima ação.
  const serverCode = typeof error.details?.serverCode === "string" ? error.details.serverCode : "";
  if (serverCode.startsWith("CNPJ_") && error.message) return error.message;
  return MANUAL_FALLBACK;
}

function toLookupResult(data: CnpjLookupDto): CnpjLookupResult {
  const address = data.address ?? {};
  const secondary = Array.isArray(data.cnaeSecondary) ? data.cnaeSecondary : [];
  return {
    cnpj: data.cnpj,
    razaoSocial: data.legalName,
    nomeFantasia: data.tradeName,
    situacao: data.status,
    abertura: data.openedAt,
    atividadePrincipal: data.cnaePrimary?.description || undefined,
    atividadesSecundarias: secondary.map((cnae) => cnae.description).filter(Boolean),
    naturezaJuridica: data.legalNature,
    email: data.email,
    telefone: data.phone,
    logradouro: address.street,
    numero: address.number,
    complemento: address.complement,
    bairro: address.district,
    municipio: address.city,
    codigoMunicipioIbge: address.cityIbge,
    uf: address.state,
    cep: address.postalCode,
    cnaePrimary: data.cnaePrimary,
    cnaeSecondary: secondary,
    legalNature: data.legalNature,
    taxRegimeHint: data.taxRegimeHint ?? null,
    branchSuggestion: data.branchSuggestion ?? null,
    provider: "dz23",
  };
}
