import { describe, expect, it } from 'vitest';

import { PARTY_ADDRESS_FISCAL_ORDER, pickFiscalPartyAddress } from '../api/src/fiscal/party-address-order.js';
import { recipientFromParty } from '../api/src/fiscal/origins/index.js';

import type { OriginParty } from '../api/src/fiscal/origins/index.js';

/*
 * F4-FIX-O19 (T6, decisão R-F4-41): endereço do destinatário/tomador quando a pessoa não tem endereço principal. Antes valia o 1º
 * da lista (posição do cadastro), que podia ser o de ENTREGA. Regra: principal → cobrança → entrega; no mesmo tipo, a posição do
 * cadastro (depois `created_at` e id, no banco). A mesma regra nos leitores da venda, da DC-e e do transporte. Dados SINTETICOS.
 */
const party = (addresses: OriginParty['addresses']): OriginParty => ({
  id: '00000000-0000-4000-8000-000000000019', kind: 'pj', name: 'Cliente SINTETICO O19', document: { kind: 'cnpj', value: '11222333000181' },
  stateRegistration: undefined, taxpayerIndicator: 'nao_contribuinte', addresses,
} as unknown as OriginParty);
const entrega = { kind: 'entrega' as const, state: 'RJ', cityIbge: '3304557' };
const cobranca = { kind: 'cobranca' as const, state: 'SP', cityIbge: '3550308' };
const principal = { kind: 'principal' as const, state: 'MG', cityIbge: '3106200' };

describe('F4-FIX-O19 (T6): endereço do destinatário sem endereço principal', () => {
  it('a ordem é principal → cobrança → entrega', () => {
    expect(PARTY_ADDRESS_FISCAL_ORDER).toEqual(['principal', 'cobranca', 'entrega']);
  });

  it('sem principal, com a entrega na posição 0 e a cobrança na 1: o destinatário é a cobrança', () => {
    expect(recipientFromParty(party([entrega, cobranca]))).toMatchObject({ uf: 'SP', cityIbge: '3550308' });
  });

  it('com principal, o principal (em qualquer posição)', () => {
    expect(recipientFromParty(party([entrega, cobranca, principal]))).toMatchObject({ uf: 'MG', cityIbge: '3106200' });
  });

  it('só entrega: a entrega; no mesmo tipo vale a posição do cadastro (a ordem que o leitor devolve)', () => {
    expect(recipientFromParty(party([entrega]))).toMatchObject({ uf: 'RJ' });
    const second = { ...cobranca, state: 'PR', cityIbge: '4106902', position: 1 };
    const first = { ...cobranca, position: 0 };
    expect(pickFiscalPartyAddress([second, first])).toBe(first);
    expect(pickFiscalPartyAddress([entrega, second])).toBe(second);
    expect(pickFiscalPartyAddress([])).toBeUndefined();
  });
});
