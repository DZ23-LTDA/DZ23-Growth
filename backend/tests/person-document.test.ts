import { describe, expect, it } from 'vitest';

import {
  formatPersonDocument,
  isValidCpf,
  normalizePersonDocument,
} from '../shared/src/person-document.js';

/**
 * CPF e CNPJ num único campo "documento" (F2-A4). CPF sintético de teste:
 * 123.456.789-09 e 987.654.321-00 (DV calculado pelo módulo 11 da Receita: pesos 10..2 e 11..2).
 */
describe('isValidCpf', () => {
  it.each(['123.456.789-09', '12345678909', ' 123 456 789 09 ', '987.654.321-00'])('%j é válido', (cpf) => {
    expect(isValidCpf(cpf)).toBe(true);
  });

  it.each([
    '111.111.111-11',
    '00000000000',
    '99999999999',
    '123.456.789-08',
    '123.456.789-19',
    '1234567890',
    '123456789090',
    '1234567890A',
    '',
  ])('%j é inválido', (cpf) => {
    expect(isValidCpf(cpf)).toBe(false);
  });

  it('recusa entrada que não é texto sem lançar', () => {
    expect(isValidCpf(undefined as unknown as string)).toBe(false);
    expect(isValidCpf(12345678909 as unknown as string)).toBe(false);
  });
});

describe('normalizePersonDocument', () => {
  it('reconhece CPF com ou sem máscara', () => {
    expect(normalizePersonDocument('123.456.789-09')).toEqual({ kind: 'cpf', value: '12345678909' });
    expect(normalizePersonDocument('12345678909')).toEqual({ kind: 'cpf', value: '12345678909' });
  });

  it('reconhece CNPJ numérico e alfanumérico pelo normalizeCnpj', () => {
    expect(normalizePersonDocument('11.222.333/0001-81')).toEqual({ kind: 'cnpj', value: '11222333000181' });
    expect(normalizePersonDocument('12.abc.345/01de-35')).toEqual({ kind: 'cnpj', value: '12ABC34501DE35' });
  });

  it.each(['111.111.111-11', '123.456.789-08', '11222333000182', '123', '', 'abc'])(
    '%j não é documento válido',
    (input) => {
      expect(normalizePersonDocument(input)).toBeNull();
    },
  );

  it('recusa entrada que não é texto sem lançar', () => {
    expect(normalizePersonDocument(null as unknown as string)).toBeNull();
  });
});

describe('formatPersonDocument', () => {
  it('aplica a máscara de CPF', () => {
    expect(formatPersonDocument({ kind: 'cpf', value: '12345678909' })).toBe('123.456.789-09');
  });

  it('aplica a máscara de CNPJ', () => {
    expect(formatPersonDocument({ kind: 'cnpj', value: '11222333000181' })).toBe('11.222.333/0001-81');
    expect(formatPersonDocument({ kind: 'cnpj', value: '12ABC34501DE35' })).toBe('12.ABC.345/01DE-35');
  });

  it('volta ao mesmo valor ao normalizar o formatado', () => {
    for (const input of ['12345678909', '11222333000181', '12ABC34501DE35']) {
      const doc = normalizePersonDocument(input);
      expect(doc).not.toBeNull();
      expect(normalizePersonDocument(formatPersonDocument(doc!))).toEqual(doc);
    }
  });
});
