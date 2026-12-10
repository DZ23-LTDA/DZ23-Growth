/**
 * F4-A6: FORMA do CFOP e dos códigos de situação tributária. Se o código existe e vale na data do fato é da tabela
 * oficial carregada (B2), nunca daqui.
 *
 * CFOP (tabela oficial IT 2023.002 v2.10, Portal Nacional da NF-e; Convênio SINIEF s/nº de 15/12/1970, Anexo II):
 * 4 dígitos; o 1º diz o sentido e o alcance — 1/2/3 entrada (interna/interestadual/exterior) e 5/6/7 saída (idem).
 * Aceita a máscara impressa `x.xxx`; o canônico é só dígitos.
 *
 * CSTs (MOC 7.0 Anexo I; NT 2025.002 v1.61 para IBS/CBS): CST ICMS 2 posições (N12), CSOSN 3 (N12a), CST IPI 2 (O09),
 * CST PIS e COFINS 2 (Q06/S06), CST IBS/CBS 3 (UB13).
 */

import { isUf } from './state-registration.js';

export type CfopDirection = 'entrada' | 'saida';
export type CfopScope = 'interna' | 'interestadual' | 'exterior';

export type FiscalCodeErrorCode = 'FISCAL_CFOP_INVALID' | 'FISCAL_UF_INVALID';

const MESSAGES: Readonly<Record<FiscalCodeErrorCode, string>> = {
  FISCAL_CFOP_INVALID: 'CFOP inválido: use 4 dígitos começando por 1, 2, 3, 5, 6 ou 7 (ex.: 5102 ou 5.102).',
  FISCAL_UF_INVALID: 'UF inválida: use a sigla em maiúsculas (ex.: SP); para o exterior, o destino é EX.',
};

export class FiscalCodeError extends Error {
  constructor(readonly code: FiscalCodeErrorCode) {
    super(`${code}: ${MESSAGES[code]}`);
    this.name = 'FiscalCodeError';
  }
}

const CFOP_DIGITS = /^[1-35-7]\d{3}$/u;
const CFOP_MASK = /^([1-35-7])\.(\d{3})$/u;
const MAX_RAW_LENGTH = 16;

/** CFOP canônico (4 dígitos) ou `null`. Aceita "5102" e "5.102", com espaço nas pontas. */
export function normalizeCfop(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_RAW_LENGTH) return null;
  const value = raw.trim();
  if (CFOP_DIGITS.test(value)) return value;
  const masked = CFOP_MASK.exec(value);
  return masked ? `${masked[1]}${masked[2]}` : null;
}

function firstDigit(cfop: string): number {
  const normalized = normalizeCfop(cfop);
  if (normalized === null) throw new FiscalCodeError('FISCAL_CFOP_INVALID');
  return Number(normalized[0]);
}

/** 1–3 entrada; 5–7 saída. CFOP sem forma → `FISCAL_CFOP_INVALID`. */
export function cfopDirection(cfop: string): CfopDirection {
  return firstDigit(cfop) < 5 ? 'entrada' : 'saida';
}

/** 1/5 interna; 2/6 interestadual; 3/7 exterior. CFOP sem forma → `FISCAL_CFOP_INVALID`. */
export function cfopScope(cfop: string): CfopScope {
  const scopeDigit = firstDigit(cfop) % 4; // 1,5 → 1; 2,6 → 2; 3,7 → 3
  return scopeDigit === 1 ? 'interna' : scopeDigit === 2 ? 'interestadual' : 'exterior';
}

/** Alcance que o CFOP precisa ter para a operação: mesma UF → interna; outra UF → interestadual; `EX` → exterior. */
export function expectedCfopScope(ufOrigin: string, ufDestination: string | 'EX'): CfopScope {
  if (!isUf(ufOrigin)) throw new FiscalCodeError('FISCAL_UF_INVALID');
  if (ufDestination === 'EX') return 'exterior';
  if (!isUf(ufDestination)) throw new FiscalCodeError('FISCAL_UF_INVALID');
  return ufOrigin === ufDestination ? 'interna' : 'interestadual';
}

function digitsShape(value: unknown, length: number): boolean {
  return typeof value === 'string' && value.length === length && /^\d+$/u.test(value);
}

/** CST do ICMS: 2 dígitos (MOC 7.0 Anexo I, N12). */
export function isCstIcmsShape(v: string): boolean {
  return digitsShape(v, 2);
}

/** CSOSN do Simples Nacional: 3 dígitos (MOC 7.0 Anexo I, N12a). */
export function isCsosnShape(v: string): boolean {
  return digitsShape(v, 3);
}

/** CST do PIS e da COFINS: 2 dígitos (MOC 7.0 Anexo I, Q06/S06). */
export function isCstPisCofinsShape(v: string): boolean {
  return digitsShape(v, 2);
}

/** CST do IPI: 2 dígitos (MOC 7.0 Anexo I, O09). */
export function isCstIpiShape(v: string): boolean {
  return digitsShape(v, 2);
}

/** CST do IBS/CBS: 3 dígitos (NT 2025.002 v1.61, UB13). Existência e vigência são da tabela (B2). */
export function isCstIbsCbsShape(v: string): boolean {
  return digitsShape(v, 3);
}
