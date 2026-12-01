import { describe, expect, it } from 'vitest';

import {
  accessResourceFor,
  WORKSPACE_ACCESS_RESOURCE_MAP,
} from '../api/src/access-control/workspace-resource-map.js';
import { KEPT_RESOURCES, type WorkspaceRecordResource } from '../api/src/workspace-records/workspace-records.types.js';
import { ACCESS_RESOURCES } from '../shared/src/access-control.js';

/*
 * F1-C2: mapa exaustivo de recurso de registro (workspace-records) para recurso de acesso.
 * Sem padrão permissivo: todo recurso mantido pela F0 tem destino explícito.
 */
const ESPERADO: Readonly<Record<Exclude<WorkspaceRecordResource, 'finance'>, string>> = {
  contacts: 'customers',
  products: 'products',
  deals: 'sales',
  'pos-quotes': 'sales',
  'finance-categories': 'finance_payables',
  'finance-cost-centers': 'finance_payables',
  inventory: 'inventory',
  purchases: 'purchases',
  'pos-suspended-sales': 'pos',
  'pos-returns': 'pos',
  'pos-commission-rules': 'pos',
  'pos-commissions': 'pos',
  'pos-operators': 'pos',
  'pos-audit': 'pos',
  whatsapp: 'inbox',
  tasks: 'tasks',
  projects: 'tasks',
  calendar: 'calendar',
  documents: 'documents',
  'financial-documents': 'documents',
  contracts: 'contracts',
  agents: 'sofia',
  knowledge: 'sofia',
  reports: 'reports',
  'health-score-settings': 'reports',
  modules: 'settings',
  automations: 'settings',
  companies: 'settings',
  users: 'users',
};

describe('accessResourceFor (F1-C2)', () => {
  it('todo recurso mantido tem destino válido e nunca lança', () => {
    for (const resource of KEPT_RESOURCES) {
      for (const data of [{}, { direction: 'pagar' }, { direction: null }, { direction: 42 }]) {
        expect(() => accessResourceFor(resource, data)).not.toThrow();
        expect(ACCESS_RESOURCES).toContain(accessResourceFor(resource, data));
      }
    }
  });

  it('o mapa cobre exatamente os recursos mantidos', () => {
    expect(Object.keys(WORKSPACE_ACCESS_RESOURCE_MAP).sort()).toEqual([...KEPT_RESOURCES].sort());
  });

  it.each(Object.entries(ESPERADO))('%s → %s', (resource, expected) => {
    expect(accessResourceFor(resource as WorkspaceRecordResource, {})).toBe(expected);
  });

  it('lançamento a pagar vai para contas a pagar', () => {
    expect(accessResourceFor('finance', { direction: 'pagar' })).toBe('finance_payables');
    expect(accessResourceFor('finance', { direction: ' Pagar ' })).toBe('finance_payables');
    expect(accessResourceFor('finance', { direction: 'out' })).toBe('finance_payables');
  });

  it('lançamento a receber (ou sem direção) vai para contas a receber', () => {
    expect(accessResourceFor('finance', { direction: 'receber' })).toBe('finance_receivables');
    expect(accessResourceFor('finance', { direction: 'in' })).toBe('finance_receivables');
    expect(accessResourceFor('finance', {})).toBe('finance_receivables');
    expect(accessResourceFor('finance', null as unknown as Record<string, unknown>)).toBe('finance_receivables');
  });

  it('recurso fora do mapa é recusado, nunca liberado por padrão', () => {
    expect(() => accessResourceFor('inexistente' as WorkspaceRecordResource, {})).toThrow(/ACCESS_RESOURCE_UNMAPPED/u);
    expect(() => accessResourceFor('__proto__' as WorkspaceRecordResource, {})).toThrow(/ACCESS_RESOURCE_UNMAPPED/u);
  });
});
