import { describe, expect, it } from 'vitest';

import { channelPhones, comparePhones, isUnreadablePhone, readPhones } from '../shared/src/phone-numbers.js';
import { PHONE_CASES } from './helpers/casos-de-telefone.js';

/* A leitura única do telefone (a mesma tabela roda no banco em seg13-telefone.integration.test.ts). */
describe('telefone: uma leitura só', () => {
  it.each(PHONE_CASES)('%j', (text, keys) => { expect(readPhones(text)).toEqual(keys); });

  it('o que tem dígito nunca some', () => {
    for (const text of ['1', '123456789012345678901234567890', '0', 'sala 3', '+', '+5', '000', '11 9 8 7 6']) {
      if (/\d/u.test(text)) expect(readPhones(text).length, text).toBeGreaterThan(0);
    }
    expect(readPhones(null)).toEqual([]);
  });

  it('endereço do canal: o país vem junto; grupo e visitante não são número', () => {
    expect(channelPhones('5511987654321')).toEqual(['5511987654321']);
    expect(channelPhones('551187654321@s.whatsapp.net')).toEqual(['5511987654321']);
    expect(channelPhones('5511987654321:12@s.whatsapp.net')).toEqual(['5511987654321']);
    expect(channelPhones('+14155550123')).toEqual(['14155550123']);
    expect(channelPhones('14155550123')).toEqual(['14155550123', '?14155550123']);
    expect(channelPhones('120363041234567890@g.us')).toEqual([]);
    expect(channelPhones('visitante-11987654321')).toEqual([]);
    expect(channelPhones(undefined)).toEqual([]);
  });

  it.each([
    ['11 98765-4321', '5511987654321', 'same'],
    ['11 8765-4321', '5511987654321', 'same'],
    ['11 98765-4321 ramal 3 / 3333-4444', '5511987654321', 'same'],
    ['21 98765-4321', '5511987654321', 'no'],
    ['98765-4321', '5511987654321', 'maybe'],
    ['20 98765-4321', '5511987654321', 'maybe'],
    ['11 98888-7777', '5511987654321', 'no'],
    ['11 98765-4321', '11987654321', 'maybe'],
    ['12', '5511987654321', 'no'],
    ['', '5511987654321', 'no'],
  ] as const)('%j com o endereço %s: %s', (text, address, match) => {
    expect(comparePhones(readPhones(text), channelPhones(address))).toBe(match);
    expect(comparePhones(channelPhones(address), readPhones(text))).toBe(match);
  });

  it('só a chave com "?" é ilegível', () => {
    expect(readPhones('11 98765-43').filter(isUnreadablePhone)).toHaveLength(1);
    expect(readPhones('98765-4321').filter(isUnreadablePhone)).toHaveLength(0);
  });
});
