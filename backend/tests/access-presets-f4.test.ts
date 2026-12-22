import { describe, expect, it } from 'vitest';

import { accessDeniedMessage } from '../api/src/access-control/require-access.js';
import { restrictedAuditSummary } from '../api/src/audit-trail/audit-visibility.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type AccessResource, type PresetProfileKey } from '../shared/src/access-control.js';
import {
  ADDED_IN_F4A1,
  CHANGED_IN_F4A1,
  F3_ACCESS_RESOURCES,
  F4_ACCESS_RESOURCES,
  PRE_F4_ACCESS_RESOURCES,
  PRE_F5_ACCESS_RESOURCES,
  PRE_F5_PRESET_PROFILE_KEYS,
  presetGrantRowsBeforeF4,
  presetGrantRowsBeforeF5,
} from './helpers/access-matrix-history.js';

/*
 * F4-A1: recursos de acesso da F4 (configurações fiscais e notas recebidas) e o quadro fiscal de cada
 * perfil pronto (plano F4, tarefa A1). A matriz esperada está escrita aqui, à mão, de propósito: é a
 * especificação, não uma cópia do código.
 *   fiscal — view lista e baixa XML/PDF; create emite; edit carta de correção, reconsultar, reenviar
 *     e-mail; delete cancela e inutiliza; approve reservado.
 *   fiscal_setup — view; edit muda configuração e regras; approve liga produção e emissão automática.
 *   fiscal_received — view; edit manifesta e dá ciência; create lança a conta a pagar sugerida.
 * F5-A1: a F5 acrescentou service_orders depois dos da F4, 3 perfis prontos e mudou compras/estoque/caixa/
 * agenda; aqui vale a matriz de antes da F5 (PRE_F5_ACCESS_RESOURCES / presetGrantRowsBeforeF5; a F5 está em
 * access-presets-f5.test.ts).
 */
const ALL = ['view', 'create', 'edit', 'delete', 'approve'];
const FISCAL_AREA = ['fiscal', 'fiscal_setup', 'fiscal_received'] as const;

type Expected = Partial<Record<AccessResource, { actions: string[]; ownOnly?: boolean }>>;

const allFiscal: Expected = {
  fiscal: { actions: ALL },
  fiscal_setup: { actions: ALL },
  fiscal_received: { actions: ALL },
};

const EXPECTED_F4: Readonly<Record<PresetProfileKey, Expected>> = {
  dono: allFiscal,
  administrador: allFiscal,
  financeiro: {
    fiscal: { actions: ['view', 'create', 'edit'] },
    fiscal_setup: { actions: ['view'] },
    fiscal_received: { actions: ['view', 'create', 'edit'] },
  },
  // Notas das próprias vendas, sem emitir.
  vendedor: { fiscal: { actions: ['view'], ownOnly: true } },
  comprador: { fiscal_received: { actions: ['view', 'create', 'edit'] } },
  atendente: {},
  // Edita regras, não liga produção nem emissão automática.
  contador: {
    fiscal: { actions: ['view', 'edit'] },
    fiscal_setup: { actions: ['view', 'edit'] },
    fiscal_received: { actions: ['view', 'edit'] },
  },
  somente_leitura: {
    fiscal: { actions: ['view'] },
    fiscal_received: { actions: ['view'] },
  },
  // F5-A1: presets novos não têm nada fiscal.
  operador_caixa: {},
  tecnico: {},
  estoquista: {},
};

function grantsIn(key: PresetProfileKey, resources: readonly string[]): Expected {
  const found: Expected = {};
  for (const grant of PRESET_PROFILES[key].grants) {
    if (!resources.includes(grant.resource)) continue;
    found[grant.resource] = grant.ownOnly ? { actions: [...grant.actions], ownOnly: true } : { actions: [...grant.actions] };
  }
  return found;
}

describe('F4-A1: recursos de acesso fiscais e presets', () => {
  it('ACCESS_RESOURCES ganha fiscal_setup e fiscal_received no fim, depois dos da F3, na ordem estável', () => {
    expect([...F4_ACCESS_RESOURCES]).toEqual(['fiscal_setup', 'fiscal_received']);
    expect(PRE_F5_ACCESS_RESOURCES.slice(-2)).toEqual(['fiscal_setup', 'fiscal_received']);
    expect(PRE_F5_ACCESS_RESOURCES.slice(-6, -2)).toEqual([...F3_ACCESS_RESOURCES]);
    expect(PRE_F5_ACCESS_RESOURCES).toHaveLength(31);
    expect(ACCESS_RESOURCES.slice(29, 31)).toEqual(['fiscal_setup', 'fiscal_received']);
    expect(new Set(ACCESS_RESOURCES).size).toBe(ACCESS_RESOURCES.length);
    expect([...PRE_F4_ACCESS_RESOURCES]).toEqual(ACCESS_RESOURCES.slice(0, 29));
  });

  it.each(PRESET_PROFILE_KEYS)('perfil pronto "%s": quadro fiscal exatamente o do plano', (key) => {
    expect(grantsIn(key, FISCAL_AREA)).toEqual(EXPECTED_F4[key]);
  });

  it('dono e administrador têm todas as ações em fiscal, fiscal_setup e fiscal_received', () => {
    for (const key of ['dono', 'administrador'] as const) {
      expect(grantsIn(key, FISCAL_AREA), key).toEqual(allFiscal);
    }
  });

  it('vendedor vê só as próprias notas e não emite', () => {
    const fiscal = PRESET_PROFILES.vendedor.grants.find((grant) => grant.resource === 'fiscal');
    expect(fiscal?.ownOnly).toBe(true);
    expect(fiscal?.actions).toEqual(['view']);
    expect(fiscal?.actions).not.toContain('create');
    expect(grantsIn('vendedor', ['fiscal_setup', 'fiscal_received'])).toEqual({});
  });

  it('contador edita regras e não liga produção', () => {
    const setup = PRESET_PROFILES.contador.grants.find((grant) => grant.resource === 'fiscal_setup');
    expect(setup?.actions).toEqual(['view', 'edit']);
    expect(setup?.actions).not.toContain('approve');
    // Financeiro só vê as configurações fiscais.
    expect(grantsIn('financeiro', ['fiscal_setup'])).toEqual({ fiscal_setup: { actions: ['view'] } });
  });

  it('atendente não tem nada fiscal', () => {
    expect(grantsIn('atendente', FISCAL_AREA)).toEqual({});
  });

  it('somente leitura nunca vê as configurações fiscais; só ver no resto', () => {
    const readOnly = PRESET_PROFILES.somente_leitura.grants.map((grant) => grant.resource);
    expect(readOnly).not.toContain('fiscal_setup');
    expect(readOnly).toContain('fiscal_received');
    for (const grant of PRESET_PROFILES.somente_leitura.grants) expect(grant.actions).toEqual(['view']);
  });

  it('fora dos recursos novos, só muda `fiscal` (vendedor ganha; financeiro e contador ganham ações)', () => {
    expect(ADDED_IN_F4A1).toEqual([{ key: 'vendedor', resource: 'fiscal', actions: ['view'], ownOnly: true }]);
    expect(CHANGED_IN_F4A1.map(({ key, resource, after }) => ({ key, resource, after }))).toEqual([
      { key: 'financeiro', resource: 'fiscal', after: ['view', 'create', 'edit'] },
      { key: 'contador', resource: 'fiscal', after: ['view', 'edit'] },
    ]);
    const before = presetGrantRowsBeforeF4(PRE_F4_ACCESS_RESOURCES);
    // F5-A1: "agora" é a matriz da F4 (antes da F5); a F5 está em access-presets-f5.test.ts.
    const now = presetGrantRowsBeforeF5(PRE_F4_ACCESS_RESOURCES);
    const differs = now.filter((row) => !before.some((old) => old.key === row.key && old.resource === row.resource
      && JSON.stringify(old.actions) === JSON.stringify(row.actions) && old.ownOnly === row.ownOnly));
    expect(differs.map((row) => `${row.key}.${row.resource}`)).toEqual(['financeiro.fiscal', 'vendedor.fiscal', 'contador.fiscal']);
    expect(now.length - before.length).toBe(1);
  });

  it('recursos da F4 no fim da lista de cada perfil (a parte anterior fica na mesma ordem)', () => {
    for (const key of PRE_F5_PRESET_PROFILE_KEYS) {
      const resources = presetGrantRowsBeforeF5(PRE_F5_ACCESS_RESOURCES).filter((row) => row.key === key).map((row) => row.resource);
      const firstF4 = resources.findIndex((resource) => (F4_ACCESS_RESOURCES as readonly string[]).includes(resource));
      if (firstF4 < 0) continue;
      expect(resources.slice(firstF4).every((resource) => (F4_ACCESS_RESOURCES as readonly string[]).includes(resource)), key).toBe(true);
    }
  });

  it('mensagem de recusa e trilha de auditoria têm nome em português para os recursos novos', () => {
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'fiscal_setup', action: 'approve' }))
      .toBe('Você não tem permissão para aprovar as configurações fiscais.');
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'fiscal_received', action: 'edit' }))
      .toBe('Você não tem permissão para editar as notas recebidas.');
    expect(accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'fiscal', action: 'view' }))
      .toBe('Você só pode ver registros seus em notas fiscais.');
    expect(restrictedAuditSummary('fiscal_setup', 'update')).toBe('Registro de Configurações fiscais alterado');
    expect(restrictedAuditSummary('fiscal_received', 'create')).toBe('Registro de Notas recebidas criado');
  });
});
