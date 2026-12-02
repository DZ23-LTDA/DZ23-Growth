/**
 * F2-A5: formato dos códigos fiscais de referência (compartilhado entre API, catálogo e telas).
 *
 * Só a FORMA do código; se ele existe na tabela oficial e se vale hoje é da consulta
 * (`GET /api/lookups/fiscal-codes/:type/:code`). O código canônico é só dígitos (é o que o banco
 * guarda); as máscaras oficiais são aceitas na entrada e devolvidas por `formatFiscalCode`.
 *
 *   NCM        8 dígitos   1006.30.21
 *   CEST       7 dígitos   01.001.00
 *   NBS        9 dígitos   1.0101.11.00
 *   cClassTrib 6 dígitos   000001 (sem máscara)
 */
export const FISCAL_CODE_TYPES = ['ncm', 'cest', 'nbs', 'cclasstrib'] as const;

export type FiscalCodeType = (typeof FISCAL_CODE_TYPES)[number];

type FiscalCodeShape = { digits: number; mask: RegExp | null; format: (digits: string) => string };

const SHAPES: Readonly<Record<FiscalCodeType, FiscalCodeShape>> = Object.freeze({
  ncm: { digits: 8, mask: /^\d{4}\.\d{2}\.\d{2}$/u, format: (d) => `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}` },
  cest: { digits: 7, mask: /^\d{2}\.\d{3}\.\d{2}$/u, format: (d) => `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5)}` },
  nbs: { digits: 9, mask: /^\d\.\d{4}\.\d{2}\.\d{2}$/u, format: (d) => `${d.slice(0, 1)}.${d.slice(1, 5)}.${d.slice(5, 7)}.${d.slice(7)}` },
  cclasstrib: { digits: 6, mask: null, format: (d) => d },
});

/** Entrada maior que isto nem é examinada (nenhum código com máscara passa de 12 caracteres). */
const MAX_RAW_LENGTH = 32;

export function isFiscalCodeType(value: unknown): value is FiscalCodeType {
  return typeof value === 'string' && (FISCAL_CODE_TYPES as readonly string[]).includes(value);
}

/**
 * Código canônico (só dígitos ASCII) ou `null` quando o formato não é o do tipo. Aceita os dígitos
 * puros ou a máscara oficial exata, com espaços nas pontas; qualquer outra pontuação é recusada.
 */
export function normalizeFiscalCode(type: FiscalCodeType, raw: string): string | null {
  if (!isFiscalCodeType(type) || typeof raw !== 'string' || raw.length > MAX_RAW_LENGTH) return null;
  const shape = SHAPES[type];
  const value = raw.trim();
  if (new RegExp(`^\\d{${shape.digits}}$`, 'u').test(value)) return value;
  if (shape.mask?.test(value)) return value.replace(/\./gu, '');
  return null;
}

/** Código canônico com a máscara oficial; o que não for canônico volta como veio. */
export function formatFiscalCode(type: FiscalCodeType, code: string): string {
  if (!isFiscalCodeType(type) || typeof code !== 'string') return code;
  const shape = SHAPES[type];
  return new RegExp(`^\\d{${shape.digits}}$`, 'u').test(code) ? shape.format(code) : code;
}

export const isNcmFormat = (raw: string): boolean => normalizeFiscalCode('ncm', raw) !== null;
export const isCestFormat = (raw: string): boolean => normalizeFiscalCode('cest', raw) !== null;
export const isNbsFormat = (raw: string): boolean => normalizeFiscalCode('nbs', raw) !== null;
export const isCClassTribFormat = (raw: string): boolean => normalizeFiscalCode('cclasstrib', raw) !== null;
