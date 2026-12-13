/**
 * F2-A5 / F4-B1: formato dos códigos fiscais de referência (compartilhado entre API, catálogo e telas).
 *
 * Só a FORMA do código; se ele existe na tabela oficial e se vale numa data é da consulta
 * (`GET /api/lookups/fiscal-codes/:type/:code`). O código canônico é o que o banco guarda (quase
 * sempre só dígitos; UF são 2 letras maiúsculas); as máscaras oficiais são aceitas na entrada e
 * devolvidas por `formatFiscalCode`.
 *
 *   F2: NCM        8 dígitos   1006.30.21
 *       CEST       7 dígitos   01.001.00
 *       NBS        9 dígitos   1.0101.11.00
 *       cClassTrib 6 dígitos   000001 (sem máscara)
 *   F4-B1 (acréscimo, sempre no fim da lista):
 *       CFOP            4 dígitos, 1.º dígito 1, 2, 3, 5, 6 ou 7      5.102
 *       CST ICMS        2 dígitos (a origem da mercadoria é à parte)  00
 *       CSOSN           3 dígitos                                     102
 *       CST IPI         2 dígitos                                     50
 *       CST PIS/COFINS  2 dígitos                                     01
 *       CST IBS/CBS     3 dígitos                                     000
 *       Município IBGE  7 dígitos (com o dígito verificador)          3550308
 *       UF              2 letras maiúsculas                           SP
 *       LC 116          4 dígitos; máscara oficial item.subitem       01.07
 *       TIPI            8 dígitos (a NCM da TIPI)                     1006.30.21
 *       indOp (NFS-e)   6 dígitos                                     010101
 *   F4 tradutor (ONB-T10, acréscimo no fim):
 *       cTribNac        6 dígitos = item e subitem da LC 116 + desdobro   01.07.01 (Anexo B da NFS-e Nacional)
 *   F4 tradutor (ONB-T13):
 *       cEnq            3 dígitos (enquadramento legal do IPI)           999 (MOC 7.0 Visão Geral, Tabela 8-6)
 *   F4 tradutor (ONB-T16):
 *       País BACEN      4 dígitos com o verificador (cPais da NF-e)      1058 (Tabela de Países, NT 2018.003)
 *   F4-M5 (NFCom):
 *       cClass NFCom    7 dígitos (classificação do item da NFCom)       0801101 (Informe Técnico NFCom 2025.001)
 */
export const FISCAL_CODE_TYPES = [
  'ncm', 'cest', 'nbs', 'cclasstrib',
  'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op',
  'ctribnac',
  'cenq',
  'pais_bacen',
  'nfcom_cclass',
] as const;

export type FiscalCodeType = (typeof FISCAL_CODE_TYPES)[number];

/** Os quatro tipos da F2: são os únicos do manifesto `/1` e da consulta pública até a B6. */
export const FISCAL_LEGACY_CODE_TYPES = ['ncm', 'cest', 'nbs', 'cclasstrib'] as const satisfies readonly FiscalCodeType[];

export type FiscalLegacyCodeType = (typeof FISCAL_LEGACY_CODE_TYPES)[number];

type FiscalCodeShape = {
  /** Padrão do código canônico, em sintaxe comum a JavaScript e PostgreSQL (vai igual ao CHECK da migração). */
  pattern: string;
  mask: RegExp | null;
  format: (code: string) => string;
  /** Texto curto para a mensagem de recusa. */
  hint: string;
  /** Aceita minúsculas na entrada e devolve maiúsculas (só UF). */
  upperCaseInput?: true;
};

const digitsOnly = (code: string): string => code;
const ncmMask = /^\d{4}\.\d{2}\.\d{2}$/u;
const ncmFormat = (d: string): string => `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}`;

const SHAPES: Readonly<Record<FiscalCodeType, FiscalCodeShape>> = Object.freeze({
  ncm: { pattern: '^[0-9]{8}$', mask: ncmMask, format: ncmFormat, hint: '8 dígitos' },
  cest: { pattern: '^[0-9]{7}$', mask: /^\d{2}\.\d{3}\.\d{2}$/u, format: (d) => `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5)}`, hint: '7 dígitos' },
  nbs: { pattern: '^[0-9]{9}$', mask: /^\d\.\d{4}\.\d{2}\.\d{2}$/u, format: (d) => `${d.slice(0, 1)}.${d.slice(1, 5)}.${d.slice(5, 7)}.${d.slice(7)}`, hint: '9 dígitos' },
  cclasstrib: { pattern: '^[0-9]{6}$', mask: null, format: digitsOnly, hint: '6 dígitos' },
  cfop: { pattern: '^[123567][0-9]{3}$', mask: /^[123567]\.\d{3}$/u, format: (d) => `${d.slice(0, 1)}.${d.slice(1)}`, hint: '4 dígitos, começando em 1, 2, 3, 5, 6 ou 7' },
  cst_icms: { pattern: '^[0-9]{2}$', mask: null, format: digitsOnly, hint: '2 dígitos' },
  csosn: { pattern: '^[0-9]{3}$', mask: null, format: digitsOnly, hint: '3 dígitos' },
  cst_ipi: { pattern: '^[0-9]{2}$', mask: null, format: digitsOnly, hint: '2 dígitos' },
  cst_pis_cofins: { pattern: '^[0-9]{2}$', mask: null, format: digitsOnly, hint: '2 dígitos' },
  cst_ibscbs: { pattern: '^[0-9]{3}$', mask: null, format: digitsOnly, hint: '3 dígitos' },
  ibge_municipio: { pattern: '^[0-9]{7}$', mask: null, format: digitsOnly, hint: '7 dígitos (código IBGE com o dígito verificador)' },
  uf: { pattern: '^[A-Z]{2}$', mask: null, format: digitsOnly, hint: '2 letras maiúsculas (ex.: SP)', upperCaseInput: true },
  lc116: { pattern: '^[0-9]{4}$', mask: /^\d{2}\.\d{2}$/u, format: (d) => `${d.slice(0, 2)}.${d.slice(2)}`, hint: '4 dígitos (item e subitem, ex.: 01.07)' },
  tipi: { pattern: '^[0-9]{8}$', mask: ncmMask, format: ncmFormat, hint: '8 dígitos' },
  ind_op: { pattern: '^[0-9]{6}$', mask: null, format: digitsOnly, hint: '6 dígitos' },
  ctribnac: { pattern: '^[0-9]{6}$', mask: /^\d{2}\.\d{2}\.\d{2}$/u, format: (d) => `${d.slice(0, 2)}.${d.slice(2, 4)}.${d.slice(4)}`, hint: '6 dígitos (item, subitem e desdobro, ex.: 01.07.01)' },
  cenq: { pattern: '^[0-9]{3}$', mask: null, format: digitsOnly, hint: '3 dígitos (código de enquadramento legal do IPI, ex.: 999)' },
  pais_bacen: { pattern: '^[0-9]{4}$', mask: null, format: digitsOnly, hint: '4 dígitos (código de país do Banco Central, ex.: 1058)' },
  nfcom_cclass: { pattern: '^[0-9]{7}$', mask: null, format: digitsOnly, hint: '7 dígitos (classificação do item da NFCom, ex.: 0801101)' },
});

const CANONICAL: Readonly<Record<FiscalCodeType, RegExp>> = Object.freeze(
  Object.fromEntries(FISCAL_CODE_TYPES.map((type) => [type, new RegExp(SHAPES[type].pattern, 'u')])) as Record<FiscalCodeType, RegExp>,
);

/** Padrão do código canônico de cada tipo (a migração põe os mesmos no CHECK de `code`). */
export const FISCAL_CODE_PATTERNS: Readonly<Record<FiscalCodeType, string>> = Object.freeze(
  Object.fromEntries(FISCAL_CODE_TYPES.map((type) => [type, SHAPES[type].pattern])) as Record<FiscalCodeType, string>,
);

/**
 * Tipo do `parent_code` de cada tipo que tem pai (município → UF; cClassTrib → CST IBS/CBS). Tipo que
 * não está aqui não aceita `parent_code`: quem precisar de um pai novo acrescenta a linha (só acréscimo).
 */
export const FISCAL_PARENT_TYPES: Readonly<Partial<Record<FiscalCodeType, FiscalCodeType>>> = Object.freeze({
  ibge_municipio: 'uf',
  cclasstrib: 'cst_ibscbs',
  ctribnac: 'lc116',
});

/** Entrada maior que isto nem é examinada (nenhum código com máscara passa de 12 caracteres). */
const MAX_RAW_LENGTH = 32;

export function isFiscalCodeType(value: unknown): value is FiscalCodeType {
  return typeof value === 'string' && (FISCAL_CODE_TYPES as readonly string[]).includes(value);
}

export function isFiscalLegacyCodeType(value: unknown): value is FiscalLegacyCodeType {
  return typeof value === 'string' && (FISCAL_LEGACY_CODE_TYPES as readonly string[]).includes(value);
}

/** Descrição curta da forma do código (para mensagens de recusa). */
export function fiscalCodeShapeHint(type: FiscalCodeType): string {
  return SHAPES[type].hint;
}

/**
 * Código canônico (o que o banco guarda) ou `null` quando o formato não é o do tipo. Aceita o código
 * puro ou a máscara oficial exata, com espaços nas pontas; qualquer outra pontuação é recusada. UF
 * aceita minúsculas e devolve maiúsculas.
 */
export function normalizeFiscalCode(type: FiscalCodeType, raw: string): string | null {
  if (!isFiscalCodeType(type) || typeof raw !== 'string' || raw.length > MAX_RAW_LENGTH) return null;
  const shape = SHAPES[type];
  const value = raw.trim();
  const candidate = shape.upperCaseInput && /^[A-Za-z]+$/u.test(value) ? value.toUpperCase() : value;
  if (CANONICAL[type].test(candidate)) return candidate;
  if (shape.mask?.test(value)) return value.replace(/\./gu, '');
  return null;
}

/** Código canônico com a máscara oficial; o que não for canônico volta como veio. */
export function formatFiscalCode(type: FiscalCodeType, code: string): string {
  if (!isFiscalCodeType(type) || typeof code !== 'string') return code;
  return CANONICAL[type].test(code) ? SHAPES[type].format(code) : code;
}

export const isNcmFormat = (raw: string): boolean => normalizeFiscalCode('ncm', raw) !== null;
export const isCestFormat = (raw: string): boolean => normalizeFiscalCode('cest', raw) !== null;
export const isNbsFormat = (raw: string): boolean => normalizeFiscalCode('nbs', raw) !== null;
export const isCClassTribFormat = (raw: string): boolean => normalizeFiscalCode('cclasstrib', raw) !== null;
