import { describe, expect, it } from 'vitest';

import {
  decideContactMatch,
  derivedIdentities,
  phoneKeys,
  planContactResolution,
} from '../api/src/inbox/links/contact-match.js';

import type { ContactState, PartyPhoneCandidate } from '../api/src/inbox/links/contact-match.js';

/* F7-A1 (REQ-F7-004): casamento por telefone e plano de junção de identidades. Funções puras; dados SINTETICO. */
const party = (partyId: string, match: 'exato' | 'nono_digito' = 'exato', active = true): PartyPhoneCandidate => ({
  partyId, name: `Cliente SINTETICO ${partyId}`, roles: ['customer'], ownerId: 'u1', active, document: null, match,
});
const contact = (id: string, input: Partial<ContactState> = {}): ContactState => ({
  tenantId: 't', companyId: 'a', id, channel: 'meta_whatsapp', externalId: id, displayName: 'SINTETICO', phone: null, partyId: null,
  partyLinkStatus: 'sem_vinculo', partyLinkedBy: null, partyLinkedAt: null, createdAt: new Date('2027-01-01T00:00:00Z'), identities: [], ...input,
});
const F = '5511987654321';
const B = 'BR.13491208655302741918';
const phone = (value = F) => ({ kind: 'telefone' as const, value });
const bsuid = (value = B) => ({ kind: 'bsuid' as const, value });

describe('phoneKeys', () => {
  it.each([
    ['+55 11 98765-4321', '5511987654321', ['551187654321']],
    ['551187654321', '551187654321', ['5511987654321']],
    ['(11) 98765-4321', '5511987654321', ['551187654321']],
    ['551133334444', '551133334444', []],
    ['+1 555 123 4567', null, []],
    ['+15551234567', null, []],
    ['', null, []],
    [null, null, []],
  ])('%s → %s', (value, exact, variants) => {
    expect(phoneKeys(value)).toEqual({ exact, variants });
  });

  it('nove dígitos que sem o 9 virariam telefone fixo não ganham variante', () => {
    expect(phoneKeys('5511933334444')).toEqual({ exact: '5511933334444', variants: [] });
  });
});

describe('decideContactMatch', () => {
  it('um cadastro idêntico → automático; dois → ambíguo, sem cadastro; só o nono dígito → sugerido', () => {
    expect(decideContactMatch([party('p1')])).toMatchObject({ status: 'automatico', partyId: 'p1' });
    const two = decideContactMatch([party('p1'), party('p2')]);
    expect(two.status).toBe('ambiguo');
    expect(two).not.toHaveProperty('partyId');
    const variant = decideContactMatch([party('p1', 'nono_digito')]);
    expect(variant.status).toBe('sugerido');
    expect(variant).not.toHaveProperty('partyId');
    expect(decideContactMatch([])).toEqual({ status: 'sem_vinculo', candidates: [] });
  });

  it('idêntico em um e nono dígito em outro é a mesma linha em dois cadastros: ambíguo', () => {
    expect(decideContactMatch([party('p1'), party('p2', 'nono_digito')]).status).toBe('ambiguo');
    expect(decideContactMatch([party('p1', 'nono_digito'), party('p2', 'nono_digito')]).status).toBe('ambiguo');
  });

  it('cadastro arquivado ou telefone que não prova a pessoa nunca liga sozinho', () => {
    expect(decideContactMatch([party('p1', 'exato', false)]).status).toBe('sugerido');
    expect(decideContactMatch([party('p1'), party('p2', 'exato', false)]).status).toBe('ambiguo');
    expect(decideContactMatch([party('p1')], { trusted: false }).status).toBe('sugerido');
  });
});

describe('derivedIdentities', () => {
  it.each([
    ['meta_whatsapp', '+5511987654321', null, [phone()]],
    ['meta_whatsapp', B, null, [bsuid()]],
    ['meta_whatsapp', '+55 (11) 98765-4321', null, [phone()]],
    ['evolution', 'cadastro-manual', '55 11 98765.4321', [phone()]],
    ['meta_whatsapp', 'pedido 12-34', null, []],
    ['meta_whatsapp', 'cadastro-manual', '+5511987654321', [phone()]],
    ['evolution', '5511987654321@s.whatsapp.net', null, [phone(), { kind: 'jid', value: '5511987654321@s.whatsapp.net' }]],
    ['evolution', '998877@lid', null, [{ kind: 'jid', value: '998877@lid' }]],
    ['web_chat', 'sessao-1', '+5511987654321', [{ kind: 'web', value: 'sessao-1' }]],
  ] as const)('%s %s', (channel, externalId, phoneValue, expected) => {
    expect(derivedIdentities(channel, externalId, phoneValue)).toEqual(expected);
  });
});

describe('planContactResolution', () => {
  const notice = { phone: F, stable: B };
  it('ninguém conhecido → cria', () => {
    expect(planContactResolution([], notice)).toEqual({ homeId: null, merge: [], release: [], review: [], takePhone: true });
  });

  it('o aviso com as duas identidades junta o contato do telefone com o do BSUID', () => {
    const plan = planContactResolution([contact('tel', { identities: [phone()] }), contact('bs', { identities: [bsuid()] })], notice);
    expect(plan).toMatchObject({ homeId: 'bs', merge: ['tel'], release: [], review: [], takePhone: true });
  });

  it('mesmo telefone com OUTRO BSUID: o número mudou de dono; não junta, só tira o telefone do antigo', () => {
    const old = contact('antigo', { identities: [phone(), bsuid('BR.111')] });
    expect(planContactResolution([old], notice)).toMatchObject({ homeId: null, merge: [], release: ['antigo'], takePhone: true });
    expect(planContactResolution([old, contact('bs', { identities: [bsuid()] })], notice)).toMatchObject({ homeId: 'bs', merge: [], release: ['antigo'], takePhone: true });
  });

  it('cadastros diferentes nos dois contatos: não junta, pede conferência e o telefone fica onde está', () => {
    const plan = planContactResolution([
      contact('tel', { identities: [phone()], partyId: 'p1', partyLinkStatus: 'automatico' }),
      contact('bs', { identities: [bsuid()], partyId: 'p2', partyLinkStatus: 'confirmado' }),
    ], notice);
    expect(plan).toMatchObject({ homeId: 'bs', merge: [], review: ['tel'], takePhone: false });
  });

  it('BSUID conhecido com outro telefone e o novo já é de outra conversa: não junta', () => {
    const plan = planContactResolution([contact('tel', { identities: [phone()] }), contact('bs', { identities: [bsuid(), phone('5511900000000')] })], notice);
    expect(plan).toMatchObject({ homeId: 'bs', merge: [], review: ['tel'], takePhone: false });
  });

  it('só telefone: dois contatos com o mesmo número se juntam, menos quando os BSUID são diferentes', () => {
    const one = contact('c1', { identities: [phone()] });
    expect(planContactResolution([one, contact('c2', { identities: [phone()] })], { phone: F })).toMatchObject({ homeId: 'c1', merge: ['c2'] });
    expect(planContactResolution([
      contact('c1', { identities: [phone(), bsuid('BR.1')] }), contact('c2', { identities: [phone(), bsuid('BR.2')] }),
    ], { phone: F })).toMatchObject({ homeId: 'c1', merge: [], review: ['c2'] });
  });
});
