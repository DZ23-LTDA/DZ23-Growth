import { isFiscalLegacyCodeType, normalizeFiscalCode } from '../../../shared/src/fiscal-codes.js';
import { CnpjUserRateLimiter } from '../public-lookups/cnpj.lookup.js';
import { pickRepresentative } from './fiscal-reference.repository.js';

import type { FiscalCodeType, FiscalLegacyCodeType } from '../../../shared/src/fiscal-codes.js';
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

const TYPE_LABEL: Readonly<Record<FiscalLegacyCodeType, string>> = Object.freeze({
  ncm: 'NCM (8 dígitos, ex.: 1006.30.21)',
  cest: 'CEST (7 dígitos, ex.: 01.001.00)',
  nbs: 'NBS (9 dígitos, ex.: 1.0101.11.00)',
  cclasstrib: 'cClassTrib (6 dígitos, ex.: 000001)',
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

/**
 * A consulta pública da F2 só atende os 4 tipos da F2. Os tipos da F4-B1 (CFOP, CST, IBGE...) já têm
 * tabela e leitura por data no repositório, mas só abrem aqui na B6, com a rota própria.
 */
function parseType(raw: unknown): FiscalLegacyCodeType {
  if (!isFiscalLegacyCodeType(raw)) {
    throw new FiscalReferenceError('FISCAL_CODE_TYPE_INVALID', 'Tipo de código desconhecido. Use ncm, cest, nbs ou cclasstrib.', 400);
  }
  return raw;
}

/** Data de hoje em Brasília (AAAA-MM-DD): é nela que se decide se um código vale. */
export function todayInBrazil(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export type FiscalReferenceScope = { tenantId: string };

export type FiscalReferenceServiceOptions = {
  repository: FiscalReferenceRepository;
  now?: () => Date;
};

/**
 * F2-A5: consulta das tabelas fiscais de referência. Só lê; a carga é do script
 * `importar-tabelas-fiscais` (dz23_migrator). Com a tabela vazia, a busca volta vazia e o código
 * exato 404: quem cadastra (catálogo, B4) valida só o formato até a carga existir (`hasTable`).
 */
export class FiscalReferenceService {
  private readonly repository: FiscalReferenceRepository;
  private readonly now: () => Date;

  constructor(options: FiscalReferenceServiceOptions) {
    this.repository = options.repository;
    this.now = options.now ?? (() => new Date());
  }

  async search(scope: FiscalReferenceScope, input: { type: unknown; q: unknown }): Promise<{ items: Array<{ code: string; description: string }> }> {
    const type = parseType(input.type);
    if (Array.isArray(input.q)) {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_INVALID', 'Envie um único termo de busca (q).', 400);
    }
    if (input.q !== undefined && input.q !== null && typeof input.q !== 'string') {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_INVALID', 'Envie um único termo de busca (q).', 400);
    }
    const term = (typeof input.q === 'string' ? input.q : '').trim().replace(/\s+/gu, ' ');
    const length = [...term].length;
    if (length < FISCAL_REFERENCE_QUERY_MIN_LENGTH) {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_TOO_SHORT', `Digite pelo menos ${FISCAL_REFERENCE_QUERY_MIN_LENGTH} letras ou números do código ou da descrição.`, 400);
    }
    if (length > FISCAL_REFERENCE_QUERY_MAX_LENGTH) {
      throw new FiscalReferenceError('FISCAL_CODE_QUERY_TOO_LONG', `Use no máximo ${FISCAL_REFERENCE_QUERY_MAX_LENGTH} caracteres na busca.`, 400);
    }
    // Só dígitos (com a pontuação da máscara): prefixo do código. Senão, texto da descrição.
    const digits = /^[\d.\s]+$/u.test(term) ? term.replace(/\D/gu, '') : '';
    const codePrefix = digits.length >= FISCAL_REFERENCE_QUERY_MIN_LENGTH ? digits.slice(0, 9) : null;
    const matches = await this.repository.search({
      tenantId: scope.tenantId,
      type,
      codePrefix,
      term: codePrefix === null ? term : null,
      today: todayInBrazil(this.now()),
      limit: FISCAL_REFERENCE_SEARCH_LIMIT,
    });
    return { items: matches.slice(0, FISCAL_REFERENCE_SEARCH_LIMIT).map((match) => ({ code: match.code, description: match.description })) };
  }

  async lookup(scope: FiscalReferenceScope, input: { type: unknown; code: unknown }): Promise<{ code: string; description: string; valid: boolean }> {
    const type = parseType(input.type);
    const code = typeof input.code === 'string' ? normalizeFiscalCode(type, input.code) : null;
    if (code === null) {
      throw new FiscalReferenceError('FISCAL_CODE_INVALID', `Código fora do formato. Confira: ${TYPE_LABEL[type]}.`, 400);
    }
    const picked = pickRepresentative(await this.repository.findByCode({ tenantId: scope.tenantId, type, code }), todayInBrazil(this.now()));
    if (!picked) {
      throw new FiscalReferenceError(
        'FISCAL_CODE_NOT_FOUND',
        'Código não encontrado na tabela oficial. Confira os dígitos ou busque pela descrição.',
        404,
      );
    }
    return { code: picked.row.code, description: picked.row.description, valid: picked.valid };
  }

  /** A tabela do tipo já foi carregada? Sem carga, quem cadastra valida só o formato. */
  async hasTable(scope: FiscalReferenceScope, type: FiscalCodeType): Promise<boolean> {
    return this.repository.hasAny(parseType(type), scope.tenantId);
  }
}
