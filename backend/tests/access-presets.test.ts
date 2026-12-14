import { describe, expect, it } from 'vitest';

import {
  PRESET_PROFILES,
  presetKeyForMembershipRole,
} from '../api/src/access-control/presets.js';
import {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  type AccessAction,
  type AccessResource,
  PRESET_PROFILE_KEYS,
} from '../shared/src/access-control.js';
import { F1_ACCESS_RESOURCES, PRE_F5_PRESET_PROFILE_KEYS, presetGrantRowsBeforeF3 } from './helpers/access-matrix-history.js';

/*
 * F1-C1: perfis prontos (presets) do controle de acesso fino. As listas abaixo são as do plano
 * (Parte C, Tarefa C1) e são a fonte única: a migração 20261201110000 grava exatamente estas
 * concessões (conferido em access-profiles-migration.test.ts).
 * F2-A2: a F2 acrescentou recursos no fim; aqui vale a parte da F1 da matriz (a da F2 está em
 * access-presets-f2.test.ts).
 * F3-A1: a F3 acrescentou concessões em recursos da F1 (vendedor: contas a receber só as suas); aqui
 * vale a matriz da F1 como o plano da F1 definiu (o acréscimo está em access-presets-f3.test.ts).
 * F4-A1: a F4 mudou `fiscal` (recurso da F1) — vendedor ganha "só os seus", financeiro e contador ganham
 * ações; aqui continua valendo a matriz da F1 (o quadro fiscal está em access-presets-f4.test.ts).
 * F5-A1: a F5 acrescentou 3 perfis prontos no fim de PRESET_PROFILE_KEYS e mudou compras/estoque/caixa/
 * agenda; aqui valem os 8 perfis da F1 (PRE_F5_PRESET_PROFILE_KEYS; a F5 está em access-presets-f5.test.ts).
 */
const ALL = [...ACCESS_ACTIONS];
const VCE: AccessAction[] = ['view', 'create', 'edit'];
const VC: AccessAction[] = ['view', 'create'];
const V: AccessAction[] = ['view'];

type Expected = Partial<Record<AccessResource, { actions: AccessAction[]; ownOnly?: boolean }>>;

function grantsOf(key: (typeof PRESET_PROFILE_KEYS)[number]): Expected {
  return Object.fromEntries(presetGrantRowsBeforeF3(F1_ACCESS_RESOURCES)
    .filter((grant) => grant.key === key)
    .map((grant) => [
    grant.resource,
    grant.ownOnly ? { actions: grant.actions as AccessAction[], ownOnly: true } : { actions: grant.actions as AccessAction[] },
  ]));
}

function everything(): Expected {
  return Object.fromEntries(F1_ACCESS_RESOURCES.map((resource) => [resource, { actions: ALL }]));
}

describe('vocabulário compartilhado (F1-C1)', () => {
  it('lista os 8 perfis prontos na ordem do plano', () => {
    expect([...PRE_F5_PRESET_PROFILE_KEYS]).toEqual([
      'dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura',
    ]);
    // F5-A1: os 8 da F1 continuam no começo, na mesma ordem.
    expect(PRESET_PROFILE_KEYS.slice(0, 8)).toEqual([...PRE_F5_PRESET_PROFILE_KEYS]);
    expect(Object.keys(PRESET_PROFILES)).toEqual([...PRESET_PROFILE_KEYS]);
  });
});

describe('perfis prontos com exatamente as listas do plano (F1-C1)', () => {
  it('dono e administrador: tudo; só o dono é dono', () => {
    expect(grantsOf('dono')).toEqual(everything());
    expect(grantsOf('administrador')).toEqual(everything());
    expect(PRESET_PROFILES.dono.isOwner).toBe(true);
    for (const key of PRESET_PROFILE_KEYS.filter((k) => k !== 'dono')) {
      expect(PRESET_PROFILES[key].isOwner, key).toBe(false);
    }
  });

  it('financeiro', () => {
    expect(grantsOf('financeiro')).toEqual({
      finance_receivables: { actions: ALL },
      finance_payables: { actions: ALL },
      bank_accounts: { actions: ALL },
      customers: { actions: VCE },
      purchases: { actions: V },
      fiscal: { actions: V },
      reports: { actions: V },
      audit: { actions: V },
      documents: { actions: VC },
    });
  });

  it('vendedor: vendas só os próprios registros', () => {
    expect(grantsOf('vendedor')).toEqual({
      customers: { actions: VCE },
      products: { actions: V },
      sales: { actions: VCE, ownOnly: true },
      inbox: { actions: VC },
      tasks: { actions: VCE },
      calendar: { actions: VCE },
    });
  });

  it('comprador', () => {
    expect(grantsOf('comprador')).toEqual({
      purchases: { actions: VCE },
      products: { actions: VCE },
      inventory: { actions: VCE },
      customers: { actions: VCE },
      finance_payables: { actions: VC },
    });
  });

  it('atendente', () => {
    expect(grantsOf('atendente')).toEqual({
      inbox: { actions: VCE },
      customers: { actions: VCE },
      tasks: { actions: VCE },
      calendar: { actions: VCE },
      sales: { actions: V },
    });
  });

  it('contador: só ver', () => {
    expect(grantsOf('contador')).toEqual({
      finance_receivables: { actions: V },
      finance_payables: { actions: V },
      bank_accounts: { actions: V },
      fiscal: { actions: V },
      reports: { actions: V },
      audit: { actions: V },
      customers: { actions: V },
      purchases: { actions: V },
    });
  });

  it('somente leitura: ver tudo, exceto configurações, usuários e auditoria', () => {
    const expected = Object.fromEntries(F1_ACCESS_RESOURCES
      .filter((resource) => !['settings', 'users', 'audit'].includes(resource))
      .map((resource) => [resource, { actions: V }]));
    expect(grantsOf('somente_leitura')).toEqual(expected);
    expect(Object.keys(expected)).toHaveLength(17);
  });

  it('cada concessão: recurso único e conhecido, ações não vazias, sem repetição e na ordem canônica', () => {
    for (const key of PRESET_PROFILE_KEYS) {
      const resources = PRESET_PROFILES[key].grants.map((grant) => grant.resource);
      expect(new Set(resources).size, key).toBe(resources.length);
      for (const grant of PRESET_PROFILES[key].grants) {
        expect(ACCESS_RESOURCES, `${key}.${grant.resource}`).toContain(grant.resource);
        expect(grant.actions.length, `${key}.${grant.resource}`).toBeGreaterThan(0);
        const canonical = ACCESS_ACTIONS.filter((action) => grant.actions.includes(action));
        expect(grant.actions, `${key}.${grant.resource}`).toEqual(canonical);
      }
    }
  });

  it('nomes em português, únicos por empresa', () => {
    const names = PRE_F5_PRESET_PROFILE_KEYS.map((key) => PRESET_PROFILES[key].name);
    expect(names).toEqual([
      'Dono', 'Administrador', 'Financeiro', 'Vendedor', 'Comprador', 'Atendente', 'Contador', 'Somente leitura',
    ]);
    // F5-A1: com os 3 novos, os nomes continuam únicos.
    const allNames = PRESET_PROFILE_KEYS.map((key) => PRESET_PROFILES[key].name);
    expect(new Set(allNames).size).toBe(allNames.length);
  });

  it('os perfis prontos são imutáveis em tempo de execução', () => {
    expect(Object.isFrozen(PRESET_PROFILES)).toBe(true);
    expect(Object.isFrozen(PRESET_PROFILES.dono)).toBe(true);
    expect(Object.isFrozen(PRESET_PROFILES.dono.grants)).toBe(true);
    expect(Object.isFrozen(PRESET_PROFILES.dono.grants[0])).toBe(true);
    expect(Object.isFrozen(PRESET_PROFILES.dono.grants[0]!.actions)).toBe(true);
  });
});

describe('perfil inicial de cada membro pelo papel atual (F1-C1)', () => {
  it.each([
    // Papel do inquilino (ativo) vale em toda empresa do inquilino, como effectiveMembershipRole.
    ['tenant_owner', 'operator', 'dono'],
    ['tenant_admin', 'viewer', 'administrador'],
    // Senão vale o papel da empresa.
    ['operator', 'company_owner', 'dono'],
    ['operator', 'company_admin', 'administrador'],
    ['operator', 'manager', 'administrador'],
    ['operator', 'operator', 'atendente'],
    ['operator', 'viewer', 'somente_leitura'],
    ['operator', 'financial', 'financeiro'],
    ['operator', 'sales', 'vendedor'],
    ['operator', 'accountant', 'contador'],
    ['operator', 'lawyer', 'somente_leitura'],
    ['operator', 'tenant_owner', 'dono'],
    ['operator', 'tenant_admin', 'administrador'],
  ] as const)('inquilino %s + empresa %s → %s', (tenantRole, companyRole, preset) => {
    expect(presetKeyForMembershipRole(tenantRole, companyRole)).toBe(preset);
  });

  it('papel desconhecido, de sistema ou de plataforma cai no menor acesso (falha fechada)', () => {
    for (const role of ['system', 'platform_owner', 'qualquer', '', 'DONO']) {
      expect(presetKeyForMembershipRole(null, role), role).toBe('somente_leitura');
    }
  });

  it('sem papel ativo no inquilino vale só o da empresa', () => {
    expect(presetKeyForMembershipRole(null, 'operator')).toBe('atendente');
    expect(presetKeyForMembershipRole(undefined, 'company_owner')).toBe('dono');
  });
});
