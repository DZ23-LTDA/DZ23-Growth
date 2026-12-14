import { describe, expect, it } from 'vitest';

import { accessDeniedMessage } from '../api/src/access-control/require-access.js';
import { auditContentVisibility, restrictedAuditSummary } from '../api/src/audit-trail/audit-visibility.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type AccessResource, type PresetProfileKey } from '../shared/src/access-control.js';
import {
  ADDED_IN_F3A1,
  F2_ACCESS_RESOURCES,
  F3_ACCESS_RESOURCES,
  PRE_F3_ACCESS_RESOURCES,
  PRE_F4_ACCESS_RESOURCES,
  presetGrantRowsBeforeF3,
  presetGrantRowsBeforeF4,
} from './helpers/access-matrix-history.js';

/*
 * F3-A1: recursos de acesso da F3 (cobranças, conciliação, pagamentos em lote, configurações do
 * financeiro) e o que cada perfil pronto ganha (plano F3, tarefa A1). A matriz esperada está escrita
 * aqui, à mão, de propósito: é a especificação, não uma cópia do código.
 * F4-A1: a F4 acrescentou fiscal_setup e fiscal_received depois dos da F3 e mudou `fiscal`; aqui vale a
 * matriz de antes da F4 (PRE_F4_ACCESS_RESOURCES / presetGrantRowsBeforeF4; a F4 está em
 * access-presets-f4.test.ts).
 */
const ALL = ['view', 'create', 'edit', 'delete', 'approve'];

type Expected = Partial<Record<AccessResource, { actions: string[]; ownOnly?: boolean }>>;

const allF3: Expected = {
  charges: { actions: ALL },
  reconciliation: { actions: ALL },
  payment_batches: { actions: ALL },
  finance_setup: { actions: ALL },
};

const EXPECTED_F3: Readonly<Record<PresetProfileKey, Expected>> = {
  dono: allF3,
  administrador: allF3,
  financeiro: allF3,
  // Gera cobrança só das próprias vendas.
  vendedor: { charges: { actions: ['view', 'create'], ownOnly: true } },
  comprador: {},
  atendente: {},
  contador: {
    charges: { actions: ['view'] },
    reconciliation: { actions: ['view'] },
    payment_batches: { actions: ['view'] },
    finance_setup: { actions: ['view'] },
  },
  // Nunca pagamentos em lote nem configurações.
  somente_leitura: {
    charges: { actions: ['view'] },
    reconciliation: { actions: ['view'] },
  },
  // F5-A1: presets novos não têm nada do financeiro.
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

describe('F3-A1: recursos de acesso da F3', () => {
  it('ACCESS_RESOURCES ganha os 4 recursos no fim, depois dos da F2, na ordem estável', () => {
    expect([...F3_ACCESS_RESOURCES]).toEqual(['charges', 'reconciliation', 'payment_batches', 'finance_setup']);
    expect(PRE_F4_ACCESS_RESOURCES.slice(-4)).toEqual(['charges', 'reconciliation', 'payment_batches', 'finance_setup']);
    expect(PRE_F4_ACCESS_RESOURCES.slice(-9, -4)).toEqual([...F2_ACCESS_RESOURCES]);
    expect(PRE_F4_ACCESS_RESOURCES).toHaveLength(29);
    expect(ACCESS_RESOURCES.slice(25, 29)).toEqual(['charges', 'reconciliation', 'payment_batches', 'finance_setup']);
    expect(new Set(ACCESS_RESOURCES).size).toBe(ACCESS_RESOURCES.length);
    expect([...PRE_F3_ACCESS_RESOURCES]).toEqual(ACCESS_RESOURCES.slice(0, 25));
    expect(ACCESS_ACTIONS).toEqual(ALL);
  });

  it.each(PRESET_PROFILE_KEYS)('perfil pronto "%s": concessões da F3 exatamente as do plano', (key) => {
    expect(grantsIn(key, F3_ACCESS_RESOURCES)).toEqual(EXPECTED_F3[key]);
  });

  it('vendedor vê contas a receber só das próprias vendas (única concessão nova fora dos recursos da F3)', () => {
    expect(grantsIn('vendedor', ['finance_receivables'])).toEqual({ finance_receivables: { actions: ['view'], ownOnly: true } });
    expect(ADDED_IN_F3A1).toEqual([{ key: 'vendedor', resource: 'finance_receivables', actions: ['view'], ownOnly: true }]);
    // Fora disso, a parte anterior à F3 da matriz não muda.
    const before = presetGrantRowsBeforeF3(PRE_F3_ACCESS_RESOURCES);
    const now = presetGrantRowsBeforeF4(PRE_F3_ACCESS_RESOURCES);
    expect(now.length - before.length).toBe(1);
    expect(now.filter((row) => !before.some((old) => old.key === row.key && old.resource === row.resource)))
      .toEqual([{ key: 'vendedor', resource: 'finance_receivables', actions: ['view'], ownOnly: true }]);
  });

  it('financeiro mantém contas a receber, a pagar e bancárias com tudo', () => {
    expect(grantsIn('financeiro', ['finance_receivables', 'finance_payables', 'bank_accounts'])).toEqual({
      finance_receivables: { actions: ALL },
      finance_payables: { actions: ALL },
      bank_accounts: { actions: ALL },
    });
  });

  it('atendente e comprador não ganham nada no financeiro novo; somente leitura nunca vê lotes nem configurações', () => {
    for (const key of ['atendente', 'comprador'] as const) {
      expect(grantsIn(key, [...F3_ACCESS_RESOURCES, 'finance_receivables']), key).toEqual({});
    }
    const readOnly = PRESET_PROFILES.somente_leitura.grants.map((grant) => grant.resource);
    expect(readOnly).not.toContain('payment_batches');
    expect(readOnly).not.toContain('finance_setup');
    for (const grant of PRESET_PROFILES.somente_leitura.grants) expect(grant.actions).toEqual(['view']);
  });

  it('recurso novo no fim da lista de cada perfil (a parte anterior fica na mesma ordem)', () => {
    for (const key of PRESET_PROFILE_KEYS) {
      const resources = presetGrantRowsBeforeF4(PRE_F4_ACCESS_RESOURCES).filter((row) => row.key === key).map((row) => row.resource);
      const firstF3 = resources.findIndex((resource) => (F3_ACCESS_RESOURCES as readonly string[]).includes(resource));
      if (firstF3 < 0) continue;
      expect(resources.slice(firstF3).every((resource) => (F3_ACCESS_RESOURCES as readonly string[]).includes(resource)), key).toBe(true);
    }
  });

  it('mensagem de recusa do servidor tem nome em português para os recursos novos', () => {
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'charges', action: 'create' }))
      .toBe('Você não tem permissão para criar cobranças.');
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'reconciliation', action: 'approve' }))
      .toBe('Você não tem permissão para aprovar a conciliação bancária.');
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'payment_batches', action: 'approve' }))
      .toBe('Você não tem permissão para aprovar pagamentos em lote.');
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'finance_setup', action: 'edit' }))
      .toBe('Você não tem permissão para editar as configurações do financeiro.');
    expect(accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'charges', action: 'view' }))
      .toBe('Você só pode ver registros seus em cobranças.');
  });

  it('trilha de auditoria: áreas novas com nome e conteúdo só para quem vê a área inteira (escopo de conta/centro fecha)', () => {
    expect(restrictedAuditSummary('charges', 'create')).toBe('Registro de Cobranças criado');
    expect(restrictedAuditSummary('payment_batches', 'approve')).toBe('Registro de Pagamentos em lote alterado');
    const grants = F3_ACCESS_RESOURCES.map((resource) => ({ resource, actions: ['view' as const], ownOnly: false }));
    const base = { profileId: 'p', profileName: 'Financeiro', isOwner: false, grants };
    const whole = auditContentVisibility('u1', { ...base, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    const restricted = auditContentVisibility('u1', { ...base, scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' } });
    for (const resource of F3_ACCESS_RESOURCES) {
      expect(whole(resource), resource).toBe(true);
      // Configurações do financeiro não têm conta nem centro de custo.
      expect(restricted(resource), resource).toBe(resource === 'finance_setup');
    }
    const ownOnly = auditContentVisibility('u1', { ...base, grants: [{ resource: 'charges', actions: ['view'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    expect(ownOnly('charges')).toBe(false);
  });
});
