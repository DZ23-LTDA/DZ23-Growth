import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type AccessResource, type PresetProfileKey } from '../shared/src/access-control.js';
import { F1_ACCESS_RESOURCES, F2_ACCESS_RESOURCES, PRE_F3_ACCESS_RESOURCES, presetGrantRowsBeforeF3 } from './helpers/access-matrix-history.js';

/*
 * F2-A2: recursos de acesso da F2 e o que cada perfil pronto ganha neles (plano F2, tarefa A2).
 * A matriz esperada está escrita aqui, à mão, de propósito: é a especificação, não uma cópia do
 * código. A parte da F1 é conferida contra a migração 20261201160000 (imutável).
 */
const ALL = ['view', 'create', 'edit', 'delete', 'approve'];

type Expected = Partial<Record<AccessResource, { actions: string[]; ownOnly?: boolean }>>;

const allF2: Expected = Object.fromEntries(F2_ACCESS_RESOURCES.map((resource) => [resource, { actions: ALL }]));

const EXPECTED_F2: Readonly<Record<PresetProfileKey, Expected>> = {
  dono: allF2,
  administrador: allF2,
  financeiro: {
    suppliers: { actions: ['view', 'create', 'edit'] },
    commissions: { actions: ['view', 'approve'] },
    credit_checks: { actions: ['view', 'create'] },
  },
  // F2-FIX18 (decisão do coordenador; plano J2): o vendedor vê só a situação de crédito da pessoa, sem
  // pontuação nem histórico — perde credit_checks (antes: view).
  vendedor: {
    commissions: { actions: ['view'], ownOnly: true },
  },
  comprador: {
    suppliers: { actions: ['view', 'create', 'edit'] },
  },
  atendente: {
    privacy_requests: { actions: ['view', 'create'] },
  },
  contador: {
    suppliers: { actions: ['view'] },
    commissions: { actions: ['view'] },
  },
  somente_leitura: {
    suppliers: { actions: ['view'] },
    commissions: { actions: ['view'] },
    data_imports: { actions: ['view'] },
  },
  // F5-A1: presets novos não têm nada da F2.
  operador_caixa: {},
  tecnico: {},
  estoquista: {},
};

function f2GrantsOf(key: PresetProfileKey): Expected {
  const found: Expected = {};
  for (const grant of PRESET_PROFILES[key].grants) {
    if (!(F2_ACCESS_RESOURCES as readonly string[]).includes(grant.resource)) continue;
    found[grant.resource] = grant.ownOnly ? { actions: [...grant.actions], ownOnly: true } : { actions: [...grant.actions] };
  }
  return found;
}

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

describe('F2-A2: recursos de acesso da F2', () => {
  it('ACCESS_RESOURCES ganha os 5 recursos no fim, na ordem estável', () => {
    // F3-A1: a F3 acrescenta depois deles; a lista de antes da F3 termina com os 5 da F2.
    expect(PRE_F3_ACCESS_RESOURCES.slice(-5)).toEqual(['suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests']);
    expect(ACCESS_RESOURCES.slice(20, 25)).toEqual(['suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests']);
    expect(PRE_F3_ACCESS_RESOURCES).toHaveLength(25);
    expect(new Set(ACCESS_RESOURCES).size).toBe(ACCESS_RESOURCES.length);
    expect(ACCESS_ACTIONS).toEqual(ALL);
  });

  it.each(PRESET_PROFILE_KEYS)('perfil pronto "%s": concessões da F2 exatamente as do plano', (key) => {
    expect(f2GrantsOf(key)).toEqual(EXPECTED_F2[key]);
  });

  it('vendedor vê comissões só as suas e não vê consulta de crédito; somente leitura nunca vê crédito nem pedidos de privacidade', () => {
    const vendedor = PRESET_PROFILES.vendedor.grants.find((grant) => grant.resource === 'commissions');
    expect(vendedor).toEqual({ resource: 'commissions', actions: ['view'], ownOnly: true });
    const readOnly = PRESET_PROFILES.somente_leitura.grants.map((grant) => grant.resource);
    expect(readOnly).not.toContain('credit_checks');
    expect(PRESET_PROFILES.vendedor.grants.map((grant) => grant.resource)).not.toContain('credit_checks');
    expect(readOnly).not.toContain('privacy_requests');
    for (const grant of PRESET_PROFILES.somente_leitura.grants) expect(grant.actions).toEqual(['view']);
  });

  it('a parte da F1 da matriz não muda (igual à migração 20261201160000)', () => {
    const sql = readFileSync(new URL('../api/src/database/migration/scripts/20261201160000_f1_provisionamento_presets.sql', import.meta.url), 'utf8');
    const from = sql.indexOf('JOIN (VALUES');
    const to = sql.indexOf(') AS preset_grant(preset_key, resource, actions, own_only)', from);
    const rows = [...sql.slice(from, to).matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1], resource: match[2], actions: quotedList(match[3]!), ownOnly: match[4] === 'true' }));
    expect(rows.length).toBeGreaterThan(0);
    // F3-A1: a parte da F1 de antes da F3 (o vendedor ganhou contas a receber na 20261203000100).
    expect(presetGrantRowsBeforeF3(F1_ACCESS_RESOURCES)).toEqual(rows);
  });

  it('dono é dono e administrador não; ações em ordem canônica e sem repetição', () => {
    expect(PRESET_PROFILES.dono.isOwner).toBe(true);
    expect(PRESET_PROFILES.administrador.isOwner).toBe(false);
    for (const key of PRESET_PROFILE_KEYS) {
      const resources = PRESET_PROFILES[key].grants.map((grant) => grant.resource);
      expect(new Set(resources).size, key).toBe(resources.length);
      for (const grant of PRESET_PROFILES[key].grants) {
        expect(grant.actions, `${key}/${grant.resource}`).toEqual(ACCESS_ACTIONS.filter((action) => grant.actions.includes(action)));
      }
    }
  });
});
