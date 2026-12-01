import { describe, expect, it } from 'vitest';

import { formatCnpj, isValidCnpj, normalizeCnpj } from '../shared/src/cnpj.js';

/**
 * CNPJ numérico e alfanumérico (IN RFB 2.229/2024): 12 posições [0-9A-Z] + 2 DV
 * numéricos; valor do caractere = ASCII − 48; pesos 2..9 da direita para a esquerda.
 */
describe('isValidCnpj', () => {
  it.each([
    '11.222.333/0001-81',
    '11222333000181',
    '12.ABC.345/01DE-35',
    '12ABC34501DE35',
    '12abc34501de35',
    ' 12.abc.345/01de-35 ',
  ])('%j é válido', (cnpj) => {
    expect(isValidCnpj(cnpj)).toBe(true);
  });

  it.each([
    '11222333000182',
    '11.222.333/0001-80',
    '12ABC34501DE36',
    '12ABC34501DE3A',
    '00000000000000',
    '11111111111111',
    'AAAAAAAAAAAA00',
    '1122233300018',
    '112223330001811',
    '11#222333000181',
    '',
  ])('%j é inválido', (cnpj) => {
    expect(isValidCnpj(cnpj)).toBe(false);
  });
});

describe('normalizeCnpj', () => {
  it('tira a máscara e põe em maiúsculas', () => {
    expect(normalizeCnpj('12abc34501de35')).toBe('12ABC34501DE35');
    expect(normalizeCnpj('12.ABC.345/01DE-35')).toBe('12ABC34501DE35');
    expect(normalizeCnpj('11.222.333/0001-81')).toBe('11222333000181');
  });

  it('devolve null para vazio, formato errado ou dígito verificador errado', () => {
    expect(normalizeCnpj('')).toBeNull();
    expect(normalizeCnpj('11222333000182')).toBeNull();
    expect(normalizeCnpj('12ABC34501DE3')).toBeNull();
  });
});

describe('formatCnpj', () => {
  it('aplica a máscara 00.000.000/0000-00 também ao alfanumérico', () => {
    expect(formatCnpj('12ABC34501DE35')).toBe('12.ABC.345/01DE-35');
    expect(formatCnpj('11222333000181')).toBe('11.222.333/0001-81');
  });
});
