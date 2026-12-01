import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { getCachedPublicApiResult, setCachedPublicApiResult } from "@/lib/publicApiCache";
import type { AddressLookupResult } from "@/types/publicApis";

/**
 * Endereço pelo CEP (F1-FIX6 item 1). O navegador não fala mais com ViaCEP, BrasilAPI ou OpenCEP
 * (isso expunha o IP do cliente a provedores externos): chama `GET /api/lookups/cep/:cep` no
 * backend, que consulta os provedores com prazo, limite de tamanho e cache. Qualquer falha termina
 * numa mensagem que diz a próxima ação: preencher na mão.
 */
const TTL_MIN = 60 * 24 * 30; // 30 dias
const MANUAL_FALLBACK = "Não foi possível consultar o CEP agora. Preencha manualmente.";

export function sanitizeCep(cep: string): string {
  return (cep || "").replace(/\D/g, "");
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

export async function lookupCep(rawCep: string): Promise<AddressLookupResult> {
  const cep = sanitizeCep(rawCep);
  if (cep.length !== 8) throw new Error("CEP inválido. Informe 8 dígitos.");

  const cacheKey = `cep:${cep}`;
  const cached = getCachedPublicApiResult<AddressLookupResult>(cacheKey);
  if (cached) return { ...cached, provider: "cache" };

  let response: ApiEnvelope<AddressLookupResult>;
  try {
    response = await api.get<ApiEnvelope<AddressLookupResult>>(`/api/lookups/cep/${cep}`, {
      retry: false,
      // Falha do CEP não pode abrir a tela de erro global: o dono segue preenchendo na mão.
      skipGlobalErrorHandler: true,
    });
  } catch (error) {
    throw new Error(messageFor(error));
  }
  const data = response?.data;
  if (!data || typeof data.city !== "string" || !data.city) throw new Error(MANUAL_FALLBACK);
  const result: AddressLookupResult = {
    cep: data.cep,
    street: data.street ?? "",
    neighborhood: data.neighborhood ?? "",
    city: data.city,
    state: data.state ?? "",
    ...(data.ibgeCode ? { ibgeCode: data.ibgeCode } : {}),
    provider: data.provider,
  };
  setCachedPublicApiResult(cacheKey, result, TTL_MIN);
  return result;
}

function messageFor(error: unknown): string {
  if (!(error instanceof ApiError)) return MANUAL_FALLBACK;
  // As mensagens do backend para o CEP já trazem a próxima ação.
  const serverCode = typeof error.details?.serverCode === "string" ? error.details.serverCode : "";
  if (serverCode.startsWith("CEP_") && error.message) return error.message;
  return MANUAL_FALLBACK;
}
