import { describe, expect, it } from 'vitest';

import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../shared/src/boleto.js';

/*
 * F3-A2: linha digitável de boleto. Fixtures sintéticas; os DVs foram conferidos por implementação
 * independente em Python (evidencias/F03/A2/referencia_boleto.py). A de 47 dígitos do Banco do
 * Brasil é o exemplo público clássico (fator 3737 = 31/12/2007, R$ 1,00).
 */

// Cobrança (47): banco 001, fator 3737 (ciclo antigo → 2007-12-31), valor R$ 1,00.
const COBRANCA_BB = '00190.50095 40144.816069 06809.350314 3 37370000000100';
// Cobrança (47): mesmo campo livre, fator 1500 (ciclo novo → 2026-07-07), valor R$ 123,45.
const COBRANCA_NOVO_CICLO = '00190500954014481606906809350314415000000012345';
// Cobrança (47) sem vencimento (fator 0000) e sem valor.
const COBRANCA_ZERADA = '23793381286007683044106006333006400000000000000';
// Arrecadação (48): "816" = valor efetivo com DV módulo 10; valor R$ 123,45.
const ARRECADACAO_MOD10 = '816200000015234500012021712311234561789012345672';
// Arrecadação (48): "818" = valor efetivo com DV módulo 11; valor R$ 123,45.
const ARRECADACAO_MOD11 = '818300000018234500012021712311234567789012345675';
// Arrecadação (48): "817" = valor de referência (não é dinheiro), módulo 10.
const ARRECADACAO_REFERENCIA = '817000000015234500012021712311234561789012345672';

describe('normalizeLinhaDigitavel', () => {
  it('fica só com os dígitos', () => {
    expect(normalizeLinhaDigitavel(COBRANCA_BB)).toBe('00190500954014481606906809350314337370000000100');
    expect(normalizeLinhaDigitavel(' 8162-0000 ')).toBe('81620000');
  });
});

describe('isValidLinhaDigitavel', () => {
  it('aceita cobrança (47) e arrecadação (48, módulos 10 e 11)', () => {
    for (const linha of [COBRANCA_BB, COBRANCA_NOVO_CICLO, COBRANCA_ZERADA, ARRECADACAO_MOD10, ARRECADACAO_MOD11, ARRECADACAO_REFERENCIA]) {
      expect(isValidLinhaDigitavel(linha)).toBe(true);
    }
  });

  it('recusa DV de campo errado, DV geral errado, tamanho errado e arrecadação sem o 8 inicial', () => {
    const digits = normalizeLinhaDigitavel(COBRANCA_BB);
    expect(isValidLinhaDigitavel(replaceAt(digits, 9, '0'))).toBe(false); // DV do campo 1 (era 5)
    expect(isValidLinhaDigitavel(replaceAt(digits, 20, '0'))).toBe(false); // DV do campo 2 (era 9)
    expect(isValidLinhaDigitavel(replaceAt(digits, 31, '0'))).toBe(false); // DV do campo 3 (era 4)
    expect(isValidLinhaDigitavel(replaceAt(digits, 32, '4'))).toBe(false); // DV geral (era 3)
    expect(isValidLinhaDigitavel(replaceAt(digits, 46, '1'))).toBe(false); // valor alterado → DV geral não bate
    expect(isValidLinhaDigitavel(digits.slice(0, 46))).toBe(false);
    expect(isValidLinhaDigitavel(replaceAt(ARRECADACAO_MOD10, 11, '0'))).toBe(false); // DV do bloco 1 (era 5)
    expect(isValidLinhaDigitavel(replaceAt(ARRECADACAO_MOD11, 3, '9'))).toBe(false); // DV geral (era 3)
    expect(isValidLinhaDigitavel(replaceAt(ARRECADACAO_MOD10, 0, '7'))).toBe(false);
    expect(isValidLinhaDigitavel(replaceAt(ARRECADACAO_MOD10, 2, '5'))).toBe(false); // identificador de valor inválido
    expect(isValidLinhaDigitavel('')).toBe(false);
    expect(isValidLinhaDigitavel(null as unknown as string)).toBe(false);
  });
});

describe('boletoAmountCents', () => {
  it('valor embutido', () => {
    expect(boletoAmountCents(COBRANCA_BB)).toBe(100);
    expect(boletoAmountCents(COBRANCA_NOVO_CICLO)).toBe(12345);
    expect(boletoAmountCents(ARRECADACAO_MOD10)).toBe(12345);
    expect(boletoAmountCents(ARRECADACAO_MOD11)).toBe(12345);
  });

  it('zerado, valor de referência ou linha inválida → null', () => {
    expect(boletoAmountCents(COBRANCA_ZERADA)).toBeNull();
    expect(boletoAmountCents(ARRECADACAO_REFERENCIA)).toBeNull();
    expect(boletoAmountCents('123')).toBeNull();
  });
});

describe('boletoDueDate', () => {
  it('ciclo novo a partir de 22/02/2025 (fator 1000)', () => {
    expect(boletoDueDate(COBRANCA_NOVO_CICLO, '2026-07-01')).toBe('2026-07-07');
  });

  it('ciclo antigo (base 07/10/1997) quando a referência está perto dele', () => {
    expect(boletoDueDate(COBRANCA_BB, '2008-01-15')).toBe('2007-12-31');
  });

  it('o mesmo fator lido hoje cai no ciclo novo', () => {
    // 3737 no ciclo novo = 2025-02-22 + 2737 dias.
    expect(boletoDueDate(COBRANCA_BB, '2027-01-01')).toBe('2032-08-21');
  });

  it('sem referência usa o hoje de São Paulo (ciclo novo nos anos atuais)', () => {
    expect(boletoDueDate(COBRANCA_NOVO_CICLO)).toBe('2026-07-07');
  });

  it('fator zerado, arrecadação ou linha inválida → null', () => {
    expect(boletoDueDate(COBRANCA_ZERADA, '2027-01-01')).toBeNull();
    expect(boletoDueDate(ARRECADACAO_MOD10, '2027-01-01')).toBeNull();
    expect(boletoDueDate('123', '2027-01-01')).toBeNull();
  });
});

function replaceAt(text: string, index: number, char: string): string {
  return `${text.slice(0, index)}${char}${text.slice(index + 1)}`;
}
