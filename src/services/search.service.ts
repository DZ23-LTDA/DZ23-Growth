import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

/**
 * Busca por registros no servidor (F1-G2 consome o `GET /api/search` da F1-G1).
 *
 * O servidor já filtra por empresa e pelo acesso efetivo da pessoa; este arquivo só monta a
 * chamada e traduz os erros. Nada é filtrado ou guardado no navegador.
 */

export const SEARCH_QUERY_MIN_LENGTH = 2;
export const SEARCH_QUERY_MAX_LENGTH = 80;

export type SearchRecordType =
  | "customer"
  | "product"
  | "sale"
  | "finance"
  | "purchase"
  | "contract"
  | "document"
  | "task"
  | "fiscal_document"
  | "conversation"
  // F2-I1/I4: fornecedor (pessoa com papel de fornecedor ou transportadora) e oportunidade do funil.
  | "supplier"
  | "opportunity"
  // F5-H3: ordem de serviço (por número e cliente); o servidor só a procura a partir da F5.
  | "service_order";

/**
 * F3-I8: o tipo `finance` agora é o título do razão (conta a receber ou a pagar, achado pela descrição, pelo número ou pela
 * pessoa). Quem lê vê "Título"; o servidor já esconde os que a pessoa não pode ver, então nada é filtrado aqui.
 */
export const FINANCE_RESULT_LABEL = "Título";

export interface SearchRecordResult {
  type: SearchRecordType;
  id: string;
  title: string;
  subtitle?: string;
  /** Tela de destino com `?registro=<id>`. */
  href: string;
  isDemo?: boolean;
  /** FIX-O15A (R4-M-01): o saldo do produto não veio por causa de contagem cega ativa (quem pede não aprova inventário). */
  blindCount?: boolean;
}

/** FIX-O15A (R4-M-01): o que a busca mostra no lugar do saldo do produto em contagem cega. */
export const SEARCH_BLIND_COUNT_LABEL = "Oculto (contagem cega)";

/** Subtítulo como a tela mostra: o do servidor e, no produto em contagem cega, "Oculto (contagem cega)". */
export function searchResultSubtitle(result: Pick<SearchRecordResult, "subtitle" | "blindCount">): string | undefined {
  const parts = [result.subtitle, result.blindCount ? SEARCH_BLIND_COUNT_LABEL : undefined].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export interface SearchRecordsResponse {
  results: SearchRecordResult[];
  tookMs: number;
}

export interface SearchRecordsOptions {
  /** Empresa aberta. Outra empresa que não a da sessão: o servidor responde 403. */
  companyId: string;
  types?: readonly SearchRecordType[];
  signal?: AbortSignal;
}

interface SearchEnvelope {
  data?: Partial<SearchRecordsResponse>;
}

export class SearchTermError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchTermError";
  }
}

export async function searchRecords(term: string, options: SearchRecordsOptions): Promise<SearchRecordsResponse> {
  const q = term.trim();
  if (q.length < SEARCH_QUERY_MIN_LENGTH) {
    throw new SearchTermError(`Digite pelo menos ${SEARCH_QUERY_MIN_LENGTH} letras.`);
  }
  if (q.length > SEARCH_QUERY_MAX_LENGTH) {
    throw new SearchTermError(`Use até ${SEARCH_QUERY_MAX_LENGTH} caracteres.`);
  }

  const query: Record<string, string> = { q, companyId: options.companyId };
  if (options.types && options.types.length > 0) query.types = options.types.join(",");

  const envelope = await api.get<SearchEnvelope>("/api/search", {
    query,
    signal: options.signal,
    retry: false,
    // A paleta mostra o próprio aviso; um 403 aqui não pode virar a tela inteira de "sem permissão".
    skipGlobalErrorHandler: true,
  });
  const data = envelope?.data ?? {};
  return {
    results: Array.isArray(data.results) ? data.results : [],
    tookMs: typeof data.tookMs === "number" ? data.tookMs : 0,
  };
}

/** Busca cancelada (termo novo, paleta fechada, troca de empresa): não é erro para mostrar. */
export function isSearchCanceled(error: unknown): boolean {
  if (error instanceof ApiError) return error.code === "canceled";
  return error instanceof DOMException && error.name === "AbortError";
}

/** Mensagem curta para a paleta, sempre com a próxima ação. */
export function describeSearchError(error: unknown): string {
  if (error instanceof SearchTermError) return error.message;
  if (error instanceof ApiError && error.httpStatus === 403) {
    if (error.details?.serverCode === "SEARCH_COMPANY_NOT_IN_SESSION") {
      return "A busca vale só para a empresa aberta. Troque de empresa e busque de novo.";
    }
    return "Você não tem permissão para buscar registros nesta empresa. Fale com quem administra a conta.";
  }
  return "Não foi possível buscar agora. Tente de novo em instantes; as telas e ações abaixo continuam disponíveis.";
}
