import { describe, expect, it } from 'vitest';

import {
  FISCAL_CODE_TYPES,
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
  it('são exatamente os 4 da tabela de referência, na ordem do CHECK da migração', () => {
    expect([...FISCAL_CODE_TYPES]).toEqual(['ncm', 'cest', 'nbs', 'cclasstrib']);
    expect(isFiscalCodeType('ncm')).toBe(true);
    expect(isFiscalCodeType('cclasstrib')).toBe(true);
    expect(isFiscalCodeType('NCM')).toBe(false);
    expect(isFiscalCodeType('cfop')).toBe(false);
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
    expect(normalizeFiscalCode('cfop' as unknown as FiscalCodeType, '5102')).toBeNull();
    expect(normalizeFiscalCode('ncm', 10063021 as unknown as string)).toBeNull();
    expect(normalizeFiscalCode('ncm', 'x'.repeat(10_000))).toBeNull();
  });
  it('formatFiscalCode devolve o que recebeu quando não é o código canônico', () => {
    expect(formatFiscalCode('ncm', '1006')).toBe('1006');
  });
});
