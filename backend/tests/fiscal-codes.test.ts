import { describe, expect, it } from 'vitest';

import {
  FISCAL_CODE_PATTERNS,
  FISCAL_CODE_TYPES,
  FISCAL_PARENT_TYPES,
  formatFiscalCode,
  isCClassTribFormat,
  isCestFormat,
  isFiscalCodeType,
  isNbsFormat,
  isNcmFormat,
  normalizeFiscalCode,
} from '../shared/src/fiscal-codes.js';

import type { FiscalCodeType } from '../shared/src/fiscal-codes.js';

/*
 * F2-A5: formatos dos códigos fiscais de referência (NCM, CEST, NBS, cClassTrib). Só a forma; a
 * existência na tabela oficial é da consulta (fiscal-reference.service.ts).
 */
describe('fiscal-codes: tipos', () => {
  it('são os 4 da F2, os 11 da F4-B1, o cTribNac, o cEnq e o país BACEN (tradutor), no fim, na ordem do CHECK da migração', () => {
    expect([...FISCAL_CODE_TYPES]).toEqual([
      'ncm', 'cest', 'nbs', 'cclasstrib',
      'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op',
      'ctribnac', 'cenq', 'pais_bacen',
      'nfcom_cclass',
    ]);
    expect(isFiscalCodeType('ncm')).toBe(true);
    expect(isFiscalCodeType('cclasstrib')).toBe(true);
    expect(isFiscalCodeType('cfop')).toBe(true);
    expect(isFiscalCodeType('NCM')).toBe(false);
    expect(isFiscalCodeType('cte')).toBe(false);
    expect(isFiscalCodeType(undefined)).toBe(false);
  });
});

describe('fiscal-codes: NCM (8 dígitos)', () => {
  it.each(['10063021', '1006.30.21', ' 1006.30.21 ', '00000000'])('aceita %j', (raw) => {
    expect(isNcmFormat(raw)).toBe(true);
  });
  it.each(['1006302', '100630211', '1006.3021', '10.06.30.21', '1006-30-21', 'abcdefgh', '', '１００６３０２１'])('recusa %j', (raw) => {
    expect(isNcmFormat(raw)).toBe(false);
  });
  it('normaliza para só dígitos e formata com a máscara oficial', () => {
    expect(normalizeFiscalCode('ncm', '1006.30.21')).toBe('10063021');
    expect(formatFiscalCode('ncm', '10063021')).toBe('1006.30.21');
  });
});

describe('fiscal-codes: CEST (7 dígitos)', () => {
  it.each(['0100100', '01.001.00', '28.064.00'])('aceita %j', (raw) => {
    expect(isCestFormat(raw)).toBe(true);
  });
  it.each(['010010', '01001000', '01.00100', '1.001.00', 'CEST0100'])('recusa %j', (raw) => {
    expect(isCestFormat(raw)).toBe(false);
  });
  it('normaliza e formata', () => {
    expect(normalizeFiscalCode('cest', '01.001.00')).toBe('0100100');
    expect(formatFiscalCode('cest', '0100100')).toBe('01.001.00');
  });
});

describe('fiscal-codes: NBS (9 dígitos, aceita a máscara 1.0101.10.00)', () => {
  it.each(['101011100', '1.0101.11.00', '1.1502.10.00'])('aceita %j', (raw) => {
    expect(isNbsFormat(raw)).toBe(true);
  });
  it.each(['10101110', '1010111000', '1.0101.1', '10101', '1.0101.11.0', '1.01011100'])('recusa %j', (raw) => {
    expect(isNbsFormat(raw)).toBe(false);
  });
  it('normaliza e formata', () => {
    expect(normalizeFiscalCode('nbs', '1.0101.11.00')).toBe('101011100');
    expect(formatFiscalCode('nbs', '101011100')).toBe('1.0101.11.00');
  });
});

describe('fiscal-codes: cClassTrib (6 dígitos)', () => {
  it.each(['000001', '200032', ' 410999 '])('aceita %j', (raw) => {
    expect(isCClassTribFormat(raw)).toBe(true);
  });
  it.each(['00001', '0000001', '000.001', '00000a'])('recusa %j', (raw) => {
    expect(isCClassTribFormat(raw)).toBe(false);
  });
  it('não tem máscara: normaliza e formata como os 6 dígitos', () => {
    expect(normalizeFiscalCode('cclasstrib', ' 000001 ')).toBe('000001');
    expect(formatFiscalCode('cclasstrib', '000001')).toBe('000001');
  });
});

describe('normalizeFiscalCode', () => {
  it('devolve null para formato inválido, tipo desconhecido e entrada que não é texto', () => {
    expect(normalizeFiscalCode('ncm', '1006')).toBeNull();
    expect(normalizeFiscalCode('cte' as unknown as FiscalCodeType, '5102')).toBeNull();
    expect(normalizeFiscalCode('ncm', 10063021 as unknown as string)).toBeNull();
    expect(normalizeFiscalCode('ncm', 'x'.repeat(10_000))).toBeNull();
  });
  it('formatFiscalCode devolve o que recebeu quando não é o código canônico', () => {
    expect(formatFiscalCode('ncm', '1006')).toBe('1006');
  });
});

describe('fiscal-codes: tipos novos da F4-B1 (forma e máscara oficial)', () => {
  it.each([
    ['cfop', '5102', '5102', '5.102'],
    ['cfop', '5.102', '5102', '5.102'],
    ['cfop', ' 1202 ', '1202', '1.202'],
    ['cst_icms', '00', '00', '00'],
    ['csosn', '102', '102', '102'],
    ['cst_ipi', '50', '50', '50'],
    ['cst_pis_cofins', '01', '01', '01'],
    ['cst_ibscbs', '000', '000', '000'],
    ['ibge_municipio', '3550308', '3550308', '3550308'],
    ['uf', 'SP', 'SP', 'SP'],
    ['uf', 'sp', 'SP', 'SP'],
    ['lc116', '0107', '0107', '01.07'],
    ['lc116', '01.07', '0107', '01.07'],
    ['tipi', '1006.30.21', '10063021', '1006.30.21'],
    ['ind_op', '010101', '010101', '010101'],
    ['ctribnac', '010701', '010701', '01.07.01'],
    ['ctribnac', '01.07.01', '010701', '01.07.01'],
    ['cenq', '999', '999', '999'],
    ['pais_bacen', '1058', '1058', '1058'],
    ['nfcom_cclass', '0801101', '0801101', '0801101'],
  ] as const)('%s aceita %j e o código canônico é %j (máscara %j)', (type, raw, canonical, masked) => {
    expect(normalizeFiscalCode(type, raw)).toBe(canonical);
    expect(formatFiscalCode(type, canonical)).toBe(masked);
  });

  it.each([
    ['cfop', '4102'], ['cfop', '8102'], ['cfop', '9102'], ['cfop', '0102'], ['cfop', '510'], ['cfop', '51022'], ['cfop', '51.02'],
    ['cst_icms', '0'], ['cst_icms', '000'], ['csosn', '10'], ['csosn', '1020'], ['cst_ipi', '5'], ['cst_pis_cofins', '001'],
    ['cst_ibscbs', '00'], ['cst_ibscbs', '0000'],
    ['ibge_municipio', '355030'], ['ibge_municipio', '35503080'], ['ibge_municipio', '3550.308'],
    ['uf', 'S'], ['uf', 'SPP'], ['uf', '35'], ['uf', 'S1'], ['uf', 'Sã'],
    ['lc116', '107'], ['lc116', '1.07'], ['lc116', '01.7'], ['lc116', '010.7'],
    ['tipi', '1006302'], ['ind_op', '01010'], ['ind_op', '0101010'], ['ind_op', '01.01.01'],
    ['ctribnac', '10701'], ['ctribnac', '0107010'], ['ctribnac', '01.0701'], ['ctribnac', '1.07.01'], ['cenq', '99'], ['cenq', '9999'], ['cenq', '9.9'], ['pais_bacen', '105'], ['pais_bacen', '01058'],
  ] as const)('%s recusa %j', (type, raw) => {
    expect(normalizeFiscalCode(type, raw)).toBeNull();
  });

  it('a forma de cada tipo é a mesma que a migração põe no CHECK do banco (FISCAL_CODE_PATTERNS)', () => {
    expect(Object.keys(FISCAL_CODE_PATTERNS)).toEqual([...FISCAL_CODE_TYPES]);
    expect(FISCAL_CODE_PATTERNS.cfop).toBe('^[123567][0-9]{3}$');
    expect(FISCAL_CODE_PATTERNS.uf).toBe('^[A-Z]{2}$');
    expect(FISCAL_CODE_PATTERNS.ibge_municipio).toBe('^[0-9]{7}$');
    expect(FISCAL_CODE_PATTERNS.lc116).toBe('^[0-9]{4}$');
    expect(FISCAL_CODE_PATTERNS.ncm).toBe('^[0-9]{8}$');
  });

  it('o pai de cada tipo que tem pai (parent_code): município → UF, cClassTrib → CST IBS/CBS e cTribNac → item da LC 116', () => {
    expect(FISCAL_PARENT_TYPES).toEqual({ ibge_municipio: 'uf', cclasstrib: 'cst_ibscbs', ctribnac: 'lc116' });
  });
});
