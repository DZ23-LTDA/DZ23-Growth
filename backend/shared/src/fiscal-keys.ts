/**
 * F4-A6: chave de acesso dos documentos fiscais eletrônicos (44 posições) e o seu dígito verificador (DV).
 *
 * Fontes oficiais (baixadas pela F4-K1, `evidencias/F04/K1/fontes/`):
 * - MOC 7.0 (NF-e/NFC-e), Visão Geral, §2.2.6.1 Tabela 2-1 (leiaute): cUF (2) · AAMM (4) · CNPJ/CPF do emitente (14) ·
 *   modelo (2) · série (3) · número (9) · tpEmis (1) · código numérico (8) · DV (1). §2.2.6.2: DV por módulo 11, pesos
 *   2..9 da direita para a esquerda; DV = 11 − resto; resto 0 ou 1 → DV 0.
 * - Nota Técnica Conjunta 2025.001 v1.00 (CNPJ alfanumérico), §5: a chave aceita letras maiúsculas nas 12 primeiras
 *   posições do CNPJ — `[0-9]{6}[A-Z0-9]{12}[0-9]{26}` — e o DV troca cada caractere pelo código ASCII − 48 antes do
 *   módulo 11 (para chave só de dígitos, a conta é a mesma de sempre).
 *
 * Só forma e DV. Se o CNPJ dentro da chave é válido, se a UF existe e se o CNPJ alfanumérico já valia no ambiente na
 * data da emissão é conferência de quem recebe a chave (o autorizador recusa; o DZ23 confere no recebimento, F1/D4).
 */

export type AccessKeyModel = '55' | '65' | '57' | '58';

export interface ParsedAccessKey {
  /** Código IBGE da UF do emitente (cUF), 2 dígitos — não a sigla. */
  uf: string;
  /** AAMM da emissão. */
  yearMonth: string;
  /** CNPJ do emitente (ou CPF com zeros à esquerda), 14 posições; pode ser alfanumérico. */
  emitterCnpj: string;
  model: AccessKeyModel;
  series: string;
  number: string;
  emissionType: string;
  randomCode: string;
  checkDigit: string;
}

export type FiscalKeyErrorCode = 'FISCAL_ACCESS_KEY_INVALID' | 'FISCAL_ACCESS_KEY_MODEL_INVALID';

const MESSAGES: Readonly<Record<FiscalKeyErrorCode, string>> = {
  FISCAL_ACCESS_KEY_INVALID: 'Chave de acesso inválida: confira as 44 posições e o dígito verificador.',
  FISCAL_ACCESS_KEY_MODEL_INVALID: 'A chave de acesso não é de NF-e, NFC-e, CT-e ou MDF-e (modelo 55, 65, 57 ou 58).',
};

export class FiscalKeyError extends Error {
  constructor(readonly code: FiscalKeyErrorCode) {
    super(`${code}: ${MESSAGES[code]}`);
    this.name = 'FiscalKeyError';
  }
}

const KEY_SHAPE = /^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$/u;
/** Forma oficial da chave de 44 posições (sem conferir o DV). Uso só como dica; para aceitar, `isValidAccessKey`. */
export const ACCESS_KEY_SHAPE: RegExp = KEY_SHAPE;
const BASE_SHAPE = /^[0-9]{6}[A-Z0-9]{12}[0-9]{25}$/u;
const MODELS: readonly AccessKeyModel[] = ['55', '65', '57', '58'];

function isAccessKeyModel(value: string): value is AccessKeyModel {
  return (MODELS as readonly string[]).includes(value);
}

function checkDigitOf(first43: string): string {
  let sum = 0;
  let weight = 2;
  for (let index = first43.length - 1; index >= 0; index -= 1) {
    sum += (first43.charCodeAt(index) - 48) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const digit = 11 - (sum % 11);
  return String(digit >= 10 ? 0 : digit);
}

/** DV das 43 primeiras posições (módulo 11, ASCII − 48). Base sem a forma oficial → `FISCAL_ACCESS_KEY_INVALID`. */
export function accessKeyCheckDigit(first43: string): string {
  if (typeof first43 !== 'string' || !BASE_SHAPE.test(first43)) throw new FiscalKeyError('FISCAL_ACCESS_KEY_INVALID');
  return checkDigitOf(first43);
}

/** 44 posições na forma oficial e DV certo. Não lança. */
export function isValidAccessKey(key: string): boolean {
  if (typeof key !== 'string' || !KEY_SHAPE.test(key)) return false;
  return checkDigitOf(key.slice(0, 43)) === key.slice(43);
}

/** Campos da chave (Tabela 2-1 do MOC). Chave inválida → `FISCAL_ACCESS_KEY_INVALID`; outro modelo → `FISCAL_ACCESS_KEY_MODEL_INVALID`. */
export function parseAccessKey(key: string): ParsedAccessKey {
  if (!isValidAccessKey(key)) throw new FiscalKeyError('FISCAL_ACCESS_KEY_INVALID');
  const model = key.slice(20, 22);
  if (!isAccessKeyModel(model)) throw new FiscalKeyError('FISCAL_ACCESS_KEY_MODEL_INVALID');
  return {
    uf: key.slice(0, 2),
    yearMonth: key.slice(2, 6),
    emitterCnpj: key.slice(6, 20),
    model,
    series: key.slice(22, 25),
    number: key.slice(25, 34),
    emissionType: key.slice(34, 35),
    randomCode: key.slice(35, 43),
    checkDigit: key.slice(43),
  };
}
