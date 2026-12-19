import { MISSIONS_CURRENT_PHASE } from '../../../shared/src/onboarding-missions.js';

import type { MissionPhase } from '../../../shared/src/onboarding-missions.js';

/**
 * Consulta e tipos da busca por registros (F1-G1). Funções puras: não leem banco nem requisição.
 *
 * A normalização de verdade (lower + unaccent) é feita pelo banco, com a mesma função que monta a
 * coluna search_text (dz23_private.search_normalize). Aqui só se valida o tamanho, escapam-se os
 * curingas do LIKE e se calcula a forma compacta de documento e telefone.
 */
export const SEARCH_TYPES = [
  'customer',
  'product',
  'sale',
  'finance',
  'purchase',
  'contract',
  'document',
  'task',
  'fiscal_document',
  'conversation',
  // F2-I1: fornecedor (parties com papel de fornecedor ou transportadora) e oportunidade (funil).
  'supplier',
  'opportunity',
  // F5-H3: ordem de serviço (por número e cliente); vale a partir da F5 (a tela entra no menu na virada J1).
  'service_order',
] as const;

export type SearchType = (typeof SEARCH_TYPES)[number];

/**
 * F2-I1, "nada anunciado sem funcionar": fase a partir da qual cada tipo entra na busca. Fornecedor e
 * oportunidade têm tela só na F2 (Fornecedores e Funil entram no menu na virada J1). A fase atual é a
 * mesma das missões (`MISSIONS_CURRENT_PHASE`, que a J1 vira de fase junto com o registro de módulos; F4-J1: hoje F4).
 */
export const SEARCH_TYPE_AVAILABLE_FROM: Readonly<Record<SearchType, MissionPhase>> = Object.freeze({
  customer: 'F1',
  product: 'F1',
  sale: 'F1',
  finance: 'F1',
  purchase: 'F1',
  contract: 'F1',
  document: 'F1',
  task: 'F1',
  fiscal_document: 'F1',
  conversation: 'F1',
  supplier: 'F2',
  opportunity: 'F2',
  service_order: 'F5',
});

export const SEARCH_CURRENT_PHASE: MissionPhase = MISSIONS_CURRENT_PHASE;

/** F5-H3: o saldo do produto na busca (razão de estoque por depósito) vale a partir desta fase. */
export const SEARCH_STOCK_AVAILABLE_FROM: MissionPhase = 'F5';

/** A fase `phase` já chegou em `from`? Compara pelo número: "F10" > "F9". */
export function searchPhaseReached(phase: MissionPhase, from: MissionPhase): boolean {
  return Number(phase.slice(1)) >= Number(from.slice(1));
}

/** Tipos que já valem na fase (na ordem de SEARCH_TYPES). Compara pelo número: "F10" > "F9". */
export function availableSearchTypes(phase: MissionPhase = SEARCH_CURRENT_PHASE): SearchType[] {
  const current = Number(phase.slice(1));
  return SEARCH_TYPES.filter((type) => Number(SEARCH_TYPE_AVAILABLE_FROM[type].slice(1)) <= current);
}

export const SEARCH_QUERY_MIN_LENGTH = 2;
export const SEARCH_QUERY_MAX_LENGTH = 80;

export type SearchQueryErrorCode =
  | 'SEARCH_QUERY_TOO_SHORT'
  | 'SEARCH_QUERY_TOO_LONG'
  | 'SEARCH_QUERY_INVALID'
  | 'SEARCH_TYPE_INVALID';

export class SearchQueryError extends Error {
  readonly statusCode = 400;

  constructor(readonly code: SearchQueryErrorCode, message: string) {
    super(message);
    this.name = 'SearchQueryError';
  }
}

export type ParsedSearchQuery = {
  /** Termo aparado, com espaços repetidos reduzidos a um (ainda sem escapar o LIKE). */
  term: string;
  /** Só letras e dígitos, quando o termo parece documento ou telefone com máscara; senão null. */
  compact: string | null;
};

export function parseSearchQuery(raw: unknown): ParsedSearchQuery {
  if (raw === undefined || raw === null) {
    throw new SearchQueryError('SEARCH_QUERY_TOO_SHORT', `Digite pelo menos ${SEARCH_QUERY_MIN_LENGTH} letras ou números para buscar.`);
  }
  if (typeof raw !== 'string') {
    throw new SearchQueryError('SEARCH_QUERY_INVALID', 'Envie um único termo de busca.');
  }
  const term = raw.trim().replace(/\s+/gu, ' ');
  const length = [...term].length;
  if (length < SEARCH_QUERY_MIN_LENGTH) {
    throw new SearchQueryError('SEARCH_QUERY_TOO_SHORT', `Digite pelo menos ${SEARCH_QUERY_MIN_LENGTH} letras ou números para buscar.`);
  }
  if (length > SEARCH_QUERY_MAX_LENGTH) {
    throw new SearchQueryError('SEARCH_QUERY_TOO_LONG', `Use no máximo ${SEARCH_QUERY_MAX_LENGTH} caracteres na busca.`);
  }
  return { term, compact: compactSearchTerm(term) };
}

/** Caracteres de máscara de CNPJ, CPF e telefone (além de letras e dígitos ASCII). */
const DOCUMENT_LIKE = /^[0-9A-Za-z\s.\-/()+]+$/u;

/**
 * Forma compacta de documento ou telefone digitado com máscara: "12.345.678/0001-90" vira
 * "12345678000190" (CNPJ alfanumérico incluso). Sem dígito, com acento ou outro símbolo, ou sem
 * nada a tirar, devolve null (a busca normal já cobre).
 */
export function compactSearchTerm(term: string): string | null {
  if (!/\d/u.test(term) || !DOCUMENT_LIKE.test(term)) return null;
  const lower = term.toLowerCase();
  const compact = lower.replace(/[^0-9a-z]/gu, '');
  if (compact.length < SEARCH_QUERY_MIN_LENGTH || compact === lower) return null;
  return compact;
}

/** Escapa `\`, `%` e `_` para o LIKE tratar o termo como texto literal (escape padrão: barra). */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

const KNOWN_TYPES: ReadonlySet<string> = new Set(SEARCH_TYPES);

/** `types=customer,product`; ausente ou vazio quer dizer todos. Tipo desconhecido é 400. */
export function parseSearchTypes(raw: unknown): SearchType[] {
  if (raw === undefined || raw === null || raw === '') return [...SEARCH_TYPES];
  if (typeof raw !== 'string') {
    throw new SearchQueryError('SEARCH_TYPE_INVALID', 'Envie os tipos separados por vírgula, numa só lista.');
  }
  const requested = [...new Set(raw.split(',').map((type) => type.trim()).filter((type) => type.length > 0))];
  const unknown = requested.filter((type) => !KNOWN_TYPES.has(type));
  if (unknown.length > 0) {
    throw new SearchQueryError('SEARCH_TYPE_INVALID', `Tipo de busca desconhecido: ${unknown.slice(0, 3).join(', ').slice(0, 120)}.`);
  }
  return requested.length > 0 ? (requested as SearchType[]) : [...SEARCH_TYPES];
}
