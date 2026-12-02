import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import {
  accessResourcesForRoles,
  decidePartyCreate,
  decidePartyDelete,
  decidePartyEdit,
  decidePartyView,
  maskPartyCpf,
  partyListScope,
  shouldMaskPartyDocument,
} from '../api/src/routes/parties/party-access.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';

/*
 * F2-B3: regras de acesso de pessoas (função pura, sem banco nem requisição).
 *   - ver   = `view` em ALGUM recurso dos papéis da pessoa (cliente → customers; fornecedor e
 *             transportadora → suppliers);
 *   - editar = `edit` em TODOS os recursos dos papéis que ela tem e dos que ganha;
 *   - criar = `create` nos recursos dos papéis pedidos; excluir = `delete` em todos;
 *   - "só os seus" vale pelo dono do cadastro; CPF mascarado para quem não edita a pessoa.
 */
function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`,
    profileName: profile.name,
    isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function custom(grants: EffectiveAccess['grants']): EffectiveAccess {
  return { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

const SUPPLIERS_ONLY = custom([{ resource: 'suppliers', actions: ['view', 'create', 'edit'], ownOnly: false }]);
const OWN_CUSTOMERS = custom([{ resource: 'customers', actions: ['view', 'create', 'edit', 'delete'], ownOnly: true }]);

const customer = { roles: ['customer'] as const, ownerId: 'outra-pessoa' };
const customerAndSupplier = { roles: ['customer', 'supplier'] as const, ownerId: 'outra-pessoa' };
const carrier = { roles: ['carrier'] as const, ownerId: 'outra-pessoa' };

describe('F2-B3: recursos por papel', () => {
  it('cliente usa customers; fornecedor e transportadora usam suppliers (sem repetir)', () => {
    expect(accessResourcesForRoles(['customer'])).toEqual(['customers']);
    expect(accessResourcesForRoles(['carrier'])).toEqual(['suppliers']);
    expect(accessResourcesForRoles(['supplier', 'carrier', 'customer'])).toEqual(['customers', 'suppliers']);
    expect(accessResourcesForRoles([])).toEqual([]);
  });
});

describe('F2-B3: ver pessoa', () => {
  it('basta view em algum recurso dos papéis', () => {
    expect(decidePartyView('u', SUPPLIERS_ONLY, customerAndSupplier).allowed).toBe(true);
    expect(decidePartyView('u', SUPPLIERS_ONLY, carrier).allowed).toBe(true);
    expect(decidePartyView('u', preset('vendedor'), customerAndSupplier).allowed).toBe(true);
  });

  it('sem view em nenhum recurso dos papéis: ACCESS_ACTION_DENIED no recurso do primeiro papel', () => {
    const decision = decidePartyView('u', SUPPLIERS_ONLY, customer);
    expect(decision).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED', target: { resource: 'customers', action: 'view' } });
    expect(decidePartyView('u', preset('vendedor'), carrier).allowed).toBe(false);
  });

  it('"só os seus": vê o próprio cadastro, não o do colega (ACCESS_OWN_ONLY)', () => {
    expect(decidePartyView('eu', OWN_CUSTOMERS, { roles: ['customer'], ownerId: 'eu' }).allowed).toBe(true);
    expect(decidePartyView('eu', OWN_CUSTOMERS, customer)).toMatchObject({ allowed: false, code: 'ACCESS_OWN_ONLY' });
  });

  it('pessoa sem papel (estado inválido) não é vista por ninguém além do dono do perfil (falha fechada)', () => {
    expect(decidePartyView('u', preset('administrador'), { roles: [], ownerId: 'u' }).allowed).toBe(false);
    expect(decidePartyView('u', preset('dono'), { roles: [], ownerId: 'u' }).allowed).toBe(true);
  });
});

describe('F2-B3: criar, editar e excluir', () => {
  it('criar exige create em todos os recursos dos papéis pedidos', () => {
    expect(decidePartyCreate('u', SUPPLIERS_ONLY, ['supplier', 'carrier']).allowed).toBe(true);
    expect(decidePartyCreate('u', SUPPLIERS_ONLY, ['supplier', 'customer'])).toMatchObject({
      allowed: false, code: 'ACCESS_ACTION_DENIED', target: { resource: 'customers', action: 'create' },
    });
    expect(decidePartyCreate('u', preset('vendedor'), ['customer']).allowed).toBe(true);
    expect(decidePartyCreate('u', preset('vendedor'), ['carrier']).allowed).toBe(false);
  });

  it('vendedor não edita pessoa que também é fornecedor (edit em todos os recursos dos papéis)', () => {
    expect(decidePartyEdit('u', preset('vendedor'), customer).allowed).toBe(true);
    expect(decidePartyEdit('u', preset('vendedor'), customerAndSupplier)).toMatchObject({
      allowed: false, code: 'ACCESS_ACTION_DENIED', target: { resource: 'suppliers', action: 'edit' },
    });
  });

  it('editar também exige edit nos recursos dos papéis que a pessoa ganha', () => {
    expect(decidePartyEdit('u', preset('vendedor'), customer, ['supplier']).allowed).toBe(false);
    expect(decidePartyEdit('u', preset('comprador'), customer, ['supplier']).allowed).toBe(true);
  });

  it('"só os seus" na edição e na exclusão: só o próprio cadastro', () => {
    expect(decidePartyEdit('eu', OWN_CUSTOMERS, { roles: ['customer'], ownerId: 'eu' }).allowed).toBe(true);
    expect(decidePartyEdit('eu', OWN_CUSTOMERS, customer)).toMatchObject({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    expect(decidePartyDelete('eu', OWN_CUSTOMERS, customer)).toMatchObject({ allowed: false, code: 'ACCESS_OWN_ONLY' });
  });

  it('excluir exige delete em todos os recursos dos papéis', () => {
    expect(decidePartyDelete('u', preset('administrador'), customerAndSupplier).allowed).toBe(true);
    expect(decidePartyDelete('u', preset('financeiro'), customer)).toMatchObject({ allowed: false, target: { resource: 'customers', action: 'delete' } });
  });

  it('acesso malformado nega (falha fechada, nunca lança)', () => {
    const broken = { profileId: 'x', profileName: 'x', isOwner: false, grants: 'tudo', scopes: {} } as unknown as EffectiveAccess;
    expect(decidePartyView('u', broken, customer).allowed).toBe(false);
    expect(decidePartyCreate('u', broken, ['customer']).allowed).toBe(false);
  });
});

describe('F2-B3: alcance da lista', () => {
  it('lista de clientes: all, own ou denied conforme a concessão de view em customers', () => {
    expect(partyListScope('u', preset('vendedor'), 'customer')).toEqual({ mode: 'all' });
    expect(partyListScope('u', preset('dono'), 'carrier')).toEqual({ mode: 'all' });
    expect(partyListScope('eu', OWN_CUSTOMERS, 'customer')).toEqual({ mode: 'own', ownerId: 'eu' });
    expect(partyListScope('u', SUPPLIERS_ONLY, 'customer')).toEqual({
      mode: 'denied', code: 'ACCESS_ACTION_DENIED', target: { resource: 'customers', action: 'view' },
    });
  });

  it('transportadoras usam suppliers', () => {
    expect(partyListScope('u', SUPPLIERS_ONLY, 'carrier')).toEqual({ mode: 'all' });
    expect(partyListScope('u', preset('vendedor'), 'carrier')).toMatchObject({ mode: 'denied' });
  });

  it('uma concessão sem "só os seus" vale mais que outra com', () => {
    const mixed = custom([
      { resource: 'customers', actions: ['view'], ownOnly: true },
      { resource: 'customers', actions: ['view'], ownOnly: false },
    ]);
    expect(partyListScope('u', mixed, 'customer')).toEqual({ mode: 'all' });
  });
});

describe('F2-B3: máscara do CPF', () => {
  it('mostra só os dígitos do meio: ***.456.789-**', () => {
    expect(maskPartyCpf('12345678909')).toBe('***.456.789-**');
  });

  it('mascara CPF para quem não edita a pessoa; CNPJ nunca é mascarado', () => {
    const pf = { roles: ['customer'] as const, ownerId: 'x', document: { kind: 'cpf' as const, value: '12345678909' } };
    const pj = { roles: ['customer'] as const, ownerId: 'x', document: { kind: 'cnpj' as const, value: '11222333000181' } };
    expect(shouldMaskPartyDocument('u', preset('somente_leitura'), pf)).toBe(true);
    expect(shouldMaskPartyDocument('u', preset('vendedor'), pf)).toBe(false);
    expect(shouldMaskPartyDocument('u', preset('somente_leitura'), pj)).toBe(false);
  });
});
