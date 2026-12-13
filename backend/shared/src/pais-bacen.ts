/**
 * F4 (tradutor, ONB-T16): código de país do Banco Central (cPais da NF-e, 4 dígitos), tabela `pais_bacen` (Tabela de Países
 * da NT 2018.003 v1.01, Portal Nacional da NF-e). Compartilhado entre o cadastro de pessoas, os tradutores e as telas.
 *
 * O MOC 7.0 (Visão Geral, seção 8.3) descreve o código como NNND com dígito verificador módulo 11 e lista 7 códigos fora
 * do algoritmo; a tabela oficial v1.01 tem 13 códigos fora dele (os 6 do MOC que estão nela e 7 incluídos ou alterados
 * depois: 0153, 0200, 0420, 3599, 4885, 5780, 7600 — ver o conversor). Por isso o DZ23 confere só a FORMA (4 dígitos) aqui
 * e a EXISTÊNCIA na tabela carregada, vigente na data, no cadastro (Postgres). O código BACEN é ESCOLHIDO no cadastro (o
 * DZ23 guarda o país em ISO 3166 alfa-2 e não há tabela oficial ISO2 → BACEN): nunca é deduzido pelo nome.
 */
export const BACEN_COUNTRY_PATTERN = /^\d{4}$/u;
/** Brasil (1058): não é "exterior". */
export const BACEN_BRAZIL = '1058';

/** Forma do código BACEN (4 dígitos); se existe na tabela vigente é conferido no cadastro. */
export function isBacenCountryCode(value: unknown): value is string {
  return typeof value === 'string' && BACEN_COUNTRY_PATTERN.test(value);
}

/** NIF do estrangeiro no cadastro (DPS v1.01: TSNIF, 1 a 40 caracteres; aqui letras, dígitos e . : / - e espaço). */
export const FOREIGN_TAX_ID_PATTERN = /^[0-9A-Za-z.:/ -]{1,40}$/u;
/** Forma do idEstrangeiro da NF-e (MOC 7.0 Anexo I, E03a: `[0-9a-zA-Z.:\-/ ]{5,20}`, ou vazio). */
export const NFE_FOREIGN_ID_PATTERN = /^[0-9A-Za-z.:/ -]{5,20}$/u;
/** Motivo de não informar o NIF (DPS v1.01, TSCodNaoNIF): 0 não informado na nota de origem; 1 dispensado; 2 não exigência. */
export const FOREIGN_TAX_ID_ABSENCE_REASONS = ['0', '1', '2'] as const;
export type ForeignTaxIdAbsenceReason = (typeof FOREIGN_TAX_ID_ABSENCE_REASONS)[number];
