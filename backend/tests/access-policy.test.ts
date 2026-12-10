import { describe, expect, it } from 'vitest';

import { decideAccess, type AccessTarget } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES, presetKeyForMembershipRole } from '../api/src/access-control/presets.js';
import {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  type AccessScopes,
  type EffectiveAccess,
  type PresetProfileKey,
} from '../shared/src/access-control.js';

/*
 * F1-C2: avaliador de acesso fino. Testes de tabela sobre os perfis prontos da C1.
 * Risco 3 do plano: lançamento antigo sem bankAccountId/costCenterId diante de um perfil com
 * escopo falha FECHADO (negado), sem lançar exceção (o handler nunca vira 500).
 */
const ALL_SCOPES: AccessScopes = { bankAccountIds: 'all', costCenterIds: 'all' };

function accessFor(key: PresetProfileKey, scopes: AccessScopes = ALL_SCOPES): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`,
    profileName: preset.name,
    isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes,
  };
}

const VENDEDOR = 'u-vendedor';
const COLEGA = 'u-colega';
const ok = { allowed: true };
const denied = (code: string) => ({ allowed: false, code });

describe('decideAccess: ação por recurso', () => {
  it('dono passa em tudo, inclusive registro de outro usuário e sem escopo', () => {
    const dono = accessFor('dono', { bankAccountIds: ['ba1'], costCenterIds: ['cc1'] });
    for (const resource of ACCESS_RESOURCES) {
      for (const action of ACCESS_ACTIONS) {
        expect(decideAccess('u-dono', dono, { resource, action, record: { ownerId: 'outro' } })).toEqual(ok);
        expect(decideAccess('u-dono', dono, { resource, action, record: {} })).toEqual(ok);
      }
    }
  });

  it('vendedor não exclui cliente', () => {
    expect(decideAccess(VENDEDOR, accessFor('vendedor'), { resource: 'customers', action: 'delete' }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
  });

  it('vendedor não tem nenhuma ação em recurso fora do perfil', () => {
    expect(decideAccess(VENDEDOR, accessFor('vendedor'), { resource: 'finance_payables', action: 'view' }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
    // F3-A1: contas a receber só ver e só as suas (títulos das próprias vendas).
    expect(decideAccess(VENDEDOR, accessFor('vendedor'), { resource: 'finance_receivables', action: 'create' }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
    expect(decideAccess(VENDEDOR, accessFor('vendedor'), { resource: 'finance_receivables', action: 'view', record: { ownerId: 'outra-pessoa' } }))
      .toEqual(denied('ACCESS_OWN_ONLY'));
  });

  it('contador vê, mas não cria lançamento', () => {
    const contador = accessFor('contador');
    expect(decideAccess('u-contador', contador, { resource: 'finance_receivables', action: 'view', record: { bankAccountId: 'ba1' } }))
      .toEqual(ok);
    expect(decideAccess('u-contador', contador, { resource: 'finance_receivables', action: 'create' }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
    expect(decideAccess('u-contador', contador, { resource: 'customers', action: 'create' }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
  });

  it('sem registro decide só pela ação (a filtragem por registro vem depois)', () => {
    expect(decideAccess(VENDEDOR, accessFor('vendedor'), { resource: 'sales', action: 'view' })).toEqual(ok);
    expect(decideAccess('u-fin', accessFor('financeiro', { bankAccountIds: ['ba1'], costCenterIds: 'all' }), {
      resource: 'finance_payables', action: 'view',
    })).toEqual(ok);
  });
});

describe('decideAccess: só os próprios (ownOnly)', () => {
  const vendedor = accessFor('vendedor');

  it('vendedor edita a própria oportunidade', () => {
    expect(decideAccess(VENDEDOR, vendedor, { resource: 'sales', action: 'edit', record: { ownerId: VENDEDOR } }))
      .toEqual(ok);
  });

  it('vendedor não edita a oportunidade do colega', () => {
    expect(decideAccess(VENDEDOR, vendedor, { resource: 'sales', action: 'edit', record: { ownerId: COLEGA } }))
      .toEqual(denied('ACCESS_OWN_ONLY'));
  });

  it('registro sem dono conhecido é negado (falha fechada)', () => {
    expect(decideAccess(VENDEDOR, vendedor, { resource: 'sales', action: 'view', record: {} }))
      .toEqual(denied('ACCESS_OWN_ONLY'));
  });

  it('ator sem identificação não casa com registro sem dono', () => {
    expect(decideAccess('', vendedor, { resource: 'sales', action: 'view', record: { ownerId: '' } }))
      .toEqual(denied('ACCESS_OWN_ONLY'));
  });

  it('ownOnly não vale para recurso concedido sem a restrição', () => {
    expect(decideAccess(VENDEDOR, vendedor, { resource: 'customers', action: 'edit', record: { ownerId: COLEGA } }))
      .toEqual(ok);
  });
});

describe('decideAccess: escopo por conta bancária e centro de custo (risco 3)', () => {
  const financeiroBa1 = accessFor('financeiro', { bankAccountIds: ['ba1'], costCenterIds: 'all' });
  const financeiroCc1 = accessFor('financeiro', { bankAccountIds: 'all', costCenterIds: ['cc1'] });
  const view = (record: AccessTarget['record']): AccessTarget => ({ resource: 'finance_receivables', action: 'view', record });

  it('financeiro restrito a ba1 vê lançamento de ba1', () => {
    expect(decideAccess('u-fin', financeiroBa1, view({ bankAccountId: 'ba1' }))).toEqual(ok);
  });

  it('financeiro restrito a ba1 não vê lançamento de ba2', () => {
    expect(decideAccess('u-fin', financeiroBa1, view({ bankAccountId: 'ba2' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
  });

  it('lançamento antigo SEM bankAccountId é negado, sem lançar exceção', () => {
    expect(() => decideAccess('u-fin', financeiroBa1, view({ bankAccountId: null }))).not.toThrow();
    expect(decideAccess('u-fin', financeiroBa1, view({ bankAccountId: null }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroBa1, view({}))).toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroBa1, view({ bankAccountId: '' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroBa1, view({ bankAccountId: 42 as unknown as string })))
      .toEqual(denied('ACCESS_SCOPE_DENIED'));
  });

  it('lançamento antigo SEM costCenterId é negado para perfil restrito por centro de custo', () => {
    expect(decideAccess('u-fin', financeiroCc1, view({ costCenterId: 'cc1' }))).toEqual(ok);
    expect(decideAccess('u-fin', financeiroCc1, view({ costCenterId: 'cc2' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroCc1, view({ costCenterId: null }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroCc1, view({ bankAccountId: 'ba1' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
  });

  it('com os dois escopos restritos, o registro precisa casar com os dois', () => {
    const ambos = accessFor('financeiro', { bankAccountIds: ['ba1'], costCenterIds: ['cc1'] });
    expect(decideAccess('u-fin', ambos, view({ bankAccountId: 'ba1', costCenterId: 'cc1' }))).toEqual(ok);
    expect(decideAccess('u-fin', ambos, view({ bankAccountId: 'ba1', costCenterId: 'cc2' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', ambos, view({ bankAccountId: 'ba1' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
  });

  it('escopo vale para contas a pagar e conta bancária também', () => {
    expect(decideAccess('u-fin', financeiroBa1, { resource: 'finance_payables', action: 'edit', record: {} }))
      .toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroBa1, { resource: 'bank_accounts', action: 'view', record: { bankAccountId: 'ba2' } }))
      .toEqual(denied('ACCESS_SCOPE_DENIED'));
    expect(decideAccess('u-fin', financeiroBa1, { resource: 'bank_accounts', action: 'view', record: { bankAccountId: 'ba1' } }))
      .toEqual(ok);
  });

  it('conta bancária não tem centro de custo: o escopo de centro de custo não a esconde', () => {
    expect(decideAccess('u-fin', financeiroCc1, { resource: 'bank_accounts', action: 'view', record: { bankAccountId: 'ba9' } }))
      .toEqual(ok);
  });

  it('escopo não se aplica a recurso fora do financeiro', () => {
    expect(decideAccess('u-fin', financeiroBa1, { resource: 'customers', action: 'view', record: {} })).toEqual(ok);
  });

  it('lista vazia de escopo nega todo registro do financeiro', () => {
    const nenhuma = accessFor('financeiro', { bankAccountIds: [], costCenterIds: 'all' });
    expect(decideAccess('u-fin', nenhuma, view({ bankAccountId: 'ba1' }))).toEqual(denied('ACCESS_SCOPE_DENIED'));
  });

  it('a ação negada vem antes do escopo', () => {
    const contadorBa1 = accessFor('contador', { bankAccountIds: ['ba1'], costCenterIds: 'all' });
    expect(decideAccess('u-cont', contadorBa1, { resource: 'finance_receivables', action: 'delete', record: {} }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
  });
});

describe('decideAccess: papel desconhecido vira somente leitura', () => {
  const key = presetKeyForMembershipRole('papel_que_nao_existe', 'outro_papel_inventado');
  const leitura = accessFor(key);

  it('o papel desconhecido cai no perfil somente_leitura', () => {
    expect(key).toBe('somente_leitura');
    expect(presetKeyForMembershipRole(null, null)).toBe('somente_leitura');
    expect(presetKeyForMembershipRole(undefined, '__proto__')).toBe('somente_leitura');
  });

  it('vê o que é de leitura e não grava nada', () => {
    for (const resource of ACCESS_RESOURCES) {
      for (const action of ['create', 'edit', 'delete', 'approve'] as const) {
        expect(decideAccess('u-x', leitura, { resource, action })).toEqual(denied('ACCESS_ACTION_DENIED'));
      }
    }
    expect(decideAccess('u-x', leitura, { resource: 'customers', action: 'view', record: { ownerId: 'outro' } })).toEqual(ok);
    expect(decideAccess('u-x', leitura, { resource: 'finance_receivables', action: 'view', record: {} })).toEqual(ok);
  });

  it('não vê configurações, usuários nem auditoria', () => {
    for (const resource of ['settings', 'users', 'audit'] as const) {
      expect(decideAccess('u-x', leitura, { resource, action: 'view' })).toEqual(denied('ACCESS_ACTION_DENIED'));
    }
  });
});

describe('decideAccess: entrada malformada nunca lança e falha fechada', () => {
  it('concessões ausentes negam', () => {
    const quebrado = { ...accessFor('financeiro'), grants: undefined } as unknown as EffectiveAccess;
    expect(() => decideAccess('u', quebrado, { resource: 'customers', action: 'view' })).not.toThrow();
    expect(decideAccess('u', quebrado, { resource: 'customers', action: 'view' })).toEqual(denied('ACCESS_ACTION_DENIED'));
  });

  it('concessão com ações inválidas nega', () => {
    const quebrado = {
      ...accessFor('financeiro'),
      grants: [null, { resource: 'customers', actions: 'view' }, { resource: 'customers' }],
    } as unknown as EffectiveAccess;
    expect(decideAccess('u', quebrado, { resource: 'customers', action: 'view' })).toEqual(denied('ACCESS_ACTION_DENIED'));
  });

  it('escopo ausente ou malformado é tratado como nenhuma conta', () => {
    const semEscopo = { ...accessFor('financeiro'), scopes: undefined } as unknown as EffectiveAccess;
    const escopoTorto = { ...accessFor('financeiro'), scopes: { bankAccountIds: 'ba1', costCenterIds: 7 } } as unknown as EffectiveAccess;
    for (const access of [semEscopo, escopoTorto]) {
      expect(() => decideAccess('u', access, { resource: 'finance_receivables', action: 'view', record: { bankAccountId: 'ba1' } }))
        .not.toThrow();
      expect(decideAccess('u', access, { resource: 'finance_receivables', action: 'view', record: { bankAccountId: 'ba1' } }))
        .toEqual(denied('ACCESS_SCOPE_DENIED'));
    }
  });

  it('acesso nulo nega sem lançar', () => {
    expect(decideAccess('u', null as unknown as EffectiveAccess, { resource: 'customers', action: 'view' }))
      .toEqual(denied('ACCESS_ACTION_DENIED'));
  });

  it('isOwner só vale quando é exatamente true', () => {
    const falsoDono = { ...accessFor('somente_leitura'), isOwner: 'true' } as unknown as EffectiveAccess;
    expect(decideAccess('u', falsoDono, { resource: 'customers', action: 'delete' })).toEqual(denied('ACCESS_ACTION_DENIED'));
  });
});
