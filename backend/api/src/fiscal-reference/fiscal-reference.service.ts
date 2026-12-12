import { FISCAL_CODE_TYPES, isFiscalCodeType, isFiscalLegacyCodeType, normalizeFiscalCode } from '../../../shared/src/fiscal-codes.js';
import { CnpjUserRateLimiter } from '../public-lookups/cnpj.lookup.js';
import { isIsoDateString, pickRepresentative } from './fiscal-reference.repository.js';

import type { FiscalCodeType } from '../../../shared/src/fiscal-codes.js';
import type { FiscalReferenceRepository } from './fiscal-reference.repository.js';

export const FISCAL_REFERENCE_SEARCH_LIMIT = 20;
export const FISCAL_REFERENCE_QUERY_MIN_LENGTH = 2;
export const FISCAL_REFERENCE_QUERY_MAX_LENGTH = 80;
export const FISCAL_REFERENCE_RATE_LIMIT_PER_MINUTE = 30;

export type FiscalReferenceErrorCode =
  | 'FISCAL_CODE_TYPE_INVALID'
  | 'FISCAL_CODE_QUERY_TOO_SHORT'
  | 'FISCAL_CODE_QUERY_TOO_LONG'
  | 'FISCAL_CODE_QUERY_INVALID'
  | 'FISCAL_CODE_DATE_REQUIRED'
  | 'FISCAL_CODE_DATE_INVALID'
  | 'FISCAL_CODE_INVALID'
  | 'FISCAL_CODE_NOT_FOUND'
  | 'FISCAL_CODE_RATE_LIMITED'
  | 'FISCAL_CODE_TENANT_REQUIRED';

/** Erro de domínio da consulta: `{ code, message }` com próxima ação; 429 leva Retry-After. */
export class FiscalReferenceError extends Error {
  readonly expose = true;
  readonly responseHeaders?: Record<string, string>;

  constructor(readonly code: FiscalReferenceErrorCode, message: string, readonly statusCode: number, retryAfterSeconds?: number) {
    super(message);
    this.name = 'FiscalReferenceError';
    if (retryAfterSeconds !== undefined) this.responseHeaders = { 'retry-after': String(retryAfterSeconds) };
  }
}

const TYPE_LABEL: Readonly<Record<FiscalCodeType, string>> = Object.freeze({
  ncm: 'NCM (8 dígitos, ex.: 1006.30.21)',
  cest: 'CEST (7 dígitos, ex.: 01.001.00)',
  nbs: 'NBS (9 dígitos, ex.: 1.0101.11.00)',
  cclasstrib: 'cClassTrib (6 dígitos, ex.: 000001)',
  cfop: 'CFOP (4 dígitos, começando em 1, 2, 3, 5, 6 ou 7, ex.: 5.102)',
  cst_icms: 'CST do ICMS (2 dígitos, ex.: 00)',
  csosn: 'CSOSN (3 dígitos, ex.: 102)',
  cst_ipi: 'CST do IPI (2 dígitos, ex.: 50)',
  cst_pis_cofins: 'CST do PIS/COFINS (2 dígitos, ex.: 01)',
  cst_ibscbs: 'CST do IBS/CBS (3 dígitos, ex.: 000)',
  ibge_municipio: 'município IBGE (7 dígitos com o dígito verificador, ex.: 3550308)',
  uf: 'UF (2 letras, ex.: SP)',
  lc116: 'item da LC 116 (4 dígitos, ex.: 01.07)',
  tipi: 'TIPI (8 dígitos, ex.: 1006.30.21)',
  ind_op: 'indOp da NFS-e (6 dígitos, ex.: 010101)',
  ctribnac: 'código de tributação nacional da NFS-e (6 dígitos, ex.: 01.07.01)',
  cenq: 'código de enquadramento legal do IPI (3 dígitos, ex.: 999)',
  pais_bacen: 'código de país do Banco Central (4 dígitos, ex.: 1058)',
  nfcom_cclass: 'classificação do item da NFCom (cClass, 7 dígitos, ex.: 0801101)',
});

/** 30 consultas por minuto por usuário, somando busca e código exato (mesma janela do CNPJ). */
export class FiscalReferenceRateLimiter extends CnpjUserRateLimiter {
  constructor(options: { max?: number; windowMs?: number; now?: () => number } = {}) {
    super({ max: FISCAL_REFERENCE_RATE_LIMIT_PER_MINUTE, windowMs: 60_000, ...options });
  }
}

export function rateLimitedFiscalReferenceError(retryAfterSeconds: number): FiscalReferenceError {
  return new FiscalReferenceError(
    'FISCAL_CODE_RATE_LIMITED',
    'Muitas consultas de código fiscal em pouco tempo. Aguarde um minuto e tente de novo.',
    429,
    retryAfterSeconds,
  );
}

export function sessionWithoutTenantError(): FiscalReferenceError {
  return new FiscalReferenceError('FISCAL_CODE_TENANT_REQUIRED', 'Abra uma empresa para consultar os códigos fiscais e tente de novo.', 403);
}

/** Sem `on` e sem empresa na sessão não há dia de empresa para assumir: pede a data em vez de usar o relógio do servidor. */
export function dateRequiredError(): FiscalReferenceError {
  return new FiscalReferenceError(
    'FISCAL_CODE_DATE_REQUIRED',
    'Informe a data do fato gerador (on, no formato AAAA-MM-DD) ou abra uma empresa para usar o dia dela.',
    400,
  );
}

function parseType(raw: unknown): FiscalCodeType {
  if (!isFiscalCodeType(raw)) {
    throw new FiscalReferenceError('FISCAL_CODE_TYPE_INVALID', `Tipo de código desconhecido. Use ${FISCAL_CODE_TYPES.join(', ')}.`, 400);
  }
  return raw;
}

/** `on` é obrigatório no serviço: a consulta é pela data do fato gerador, nunca por "hoje" assumido aqui dentro. */
function parseOn(raw: unknown): string {
  if (raw === undefined || raw === null) throw dateRequiredError();
  if (!isIsoDateString(raw)) {
    throw new FiscalReferenceError('FISCAL_CODE_DATE_INVALID', 'Data inválida. Use uma data real no formato AAAA-MM-DD (ex.: 2026-12-31).', 400);
  }
  return raw;
}

export type FiscalReferenceScope = { tenantId: string };

export type FiscalReferenceServiceOptions = {
  repository: FiscalReferenceRepository;
};

/** Um código que vale na data consultada (busca). */
export type FiscalReferenceSearchItem = {
  code: string;
  description: string;
  validFrom: string;
  validTo: string | null;
  sourceVersion: string;
};

export type FiscalReferenceSearchResult = { validOn: string; items: FiscalReferenceSearchItem[] };

/** O código exato na data: `valid` diz se vale nela; as datas e a versão são da vigência que representa o código. */
export type FiscalReferenceLookupResult = FiscalReferenceSearchItem & { valid: boolean; validOn: string };

/**
 * F2-A5 / F4-B6: consulta das tabelas fiscais de referência pela DATA DO FATO (`on`, AAAA-MM-DD, obrigatória).
 * Só lê; a carga é do script `importar-tabelas-fiscais` (dz23_migrator). Sem relógio aqui dentro: quem chama
 * decide a data (a API usa o dia da empresa da sessão quando a pessoa não informa). Com a tabela vazia, a busca
 * volta vazia e o código exato 404: quem cadastra (catálogo) valida só o formato até a carga existir (`hasTable`).
 */
export class FiscalReferenceService {
  private readonly repository: FiscalReferenceRepository;

  constructor(options: FiscalReferenceServiceOptions) {
    this.repository = options.repository;
  }

  async search(scope: FiscalReferenceScope, input: { type: unknown; q: unknown; on?: unknown }): Promise<FiscalReferenceSearchResult> {
    const type = parseType(input.type);
    if (Array.isArray(input.q)) {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_INVALID', 'Envie um único termo de busca (q).', 400);
    }
    if (input.q !== undefined && input.q !== null && typeof input.q !== 'string') {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_INVALID', 'Envie um único termo de busca (q).', 400);
    }
    const term = (typeof input.q === 'string' ? input.q : '').trim().replace(/\s+/gu, ' ');
    const length = [...term].length;
    // Tipos curtos da F4 (CFOP, CST, LC 116) listam por 1 dígito ("5" = as saídas); os da F2 e o texto pedem 2.
    const minLength = /^\d$/u.test(term) && !isFiscalLegacyCodeType(type) ? 1 : FISCAL_REFERENCE_QUERY_MIN_LENGTH;
    if (length < minLength) {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_TOO_SHORT', `Digite pelo menos ${FISCAL_REFERENCE_QUERY_MIN_LENGTH} letras ou números do código ou da descrição.`, 400);
    }
    if (length > FISCAL_REFERENCE_QUERY_MAX_LENGTH) {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_TOO_LONG', `Use no máximo ${FISCAL_REFERENCE_QUERY_MAX_LENGTH} caracteres na busca.`, 400);
    }
    const on = parseOn(input.on);
    const entries = await this.repository.search(type, term, on, scope.tenantId);
    return {
      validOn: on,
      items: entries.slice(0, FISCAL_REFERENCE_SEARCH_LIMIT).map((entry) => ({
        code: entry.code,
        description: entry.description,
        validFrom: entry.validFrom,
        validTo: entry.validTo,
        sourceVersion: entry.sourceVersion,
      })),
    };
  }

  async lookup(scope: FiscalReferenceScope, input: { type: unknown; code: unknown; on?: unknown }): Promise<FiscalReferenceLookupResult> {
    const type = parseType(input.type);
    const code = typeof input.code === 'string' ? normalizeFiscalCode(type, input.code) : null;
    if (code === null) {
      throw new FiscalReferenceError('FISCAL_CODE_INVALID', `Código fora do formato. Confira: ${TYPE_LABEL[type]}.`, 400);
    }
    const on = parseOn(input.on);
    const picked = pickRepresentative(await this.repository.findByCode({ tenantId: scope.tenantId, type, code }), on);
    if (!picked) {
      throw new FiscalReferenceError(
        'FISCAL_CODE_NOT_FOUND',
        'Código não encontrado na tabela oficial. Confira os dígitos ou busque pela descrição.',
        404,
      );
    }
    const { row } = picked;
    return {
      code: row.code,
      description: row.description,
      valid: picked.valid,
      validOn: on,
      validFrom: row.validFrom,
      validTo: row.validTo,
      sourceVersion: row.sourceVersion,
    };
  }

  /** A tabela do tipo já foi carregada? Sem carga, quem cadastra valida só o formato. */
  async hasTable(scope: FiscalReferenceScope, type: FiscalCodeType): Promise<boolean> {
    return this.repository.hasAny(parseType(type), scope.tenantId);
  }
}
