import { describe, expect, it } from 'vitest';

import { isIsoDate, normalizeInstant, postedOnFrom } from '../api/src/banking/open-finance/http.js';

/*
 * F3-FIX1 (e): datas do Open Finance. Uma data que não existe (30 de fevereiro, mês 13) é recusada também
 * quando vem com hora — o Date do JavaScript "ajustaria" para outro dia e o lançamento cairia na data errada.
 */
describe('normalizeInstant e datas do Open Finance', () => {
  it('aceita data e instante válidos', () => {
    expect(normalizeInstant('2027-02-28')).toBe('2027-02-28T00:00:00.000Z');
    expect(normalizeInstant('2027-02-28T10:15:00Z')).toBe('2027-02-28T10:15:00.000Z');
    expect(normalizeInstant('2027-02-28T10:15:00-03:00')).toBe('2027-02-28T13:15:00.000Z');
    expect(normalizeInstant('2028-02-29 23:59')).toBe('2028-02-29T23:59:00.000Z');
  });

  it.each([
    '2027-02-30T10:00:00Z',
    '2027-02-29T00:00:00-03:00',
    '2027-13-01T10:00:00Z',
    '2027-04-31 08:00',
    '2027-00-10T10:00:00Z',
  ])('recusa data inexistente com hora: %s', (value) => {
    expect(normalizeInstant(value)).toBeNull();
    expect(postedOnFrom(value)).toBeNull();
  });

  it('recusa data inexistente sem hora e hora inválida', () => {
    expect(normalizeInstant('2027-02-30')).toBeNull();
    expect(isIsoDate('2027-02-30')).toBe(false);
    expect(normalizeInstant('2027-02-28T25:00:00Z')).toBeNull();
  });
});
