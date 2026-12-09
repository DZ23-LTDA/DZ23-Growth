import { describe, expect, it } from 'vitest';

import {
  accessResourceFor,
  WORKSPACE_ACCESS_RESOURCE_MAP,
} from '../api/src/access-control/workspace-resource-map.js';
import { LEGACY_FINANCE_RESOURCES } from '../api/src/finance/legacy/legacy-finance-resources.js';
import { ResourceMovedError } from '../api/src/workspace-records/moved-resources.js';
import { KEPT_RESOURCES, type WorkspaceRecordResource } from '../api/src/workspace-records/workspace-records.types.js';
import { ACCESS_RESOURCES } from '../shared/src/access-control.js';

import type { ActiveWorkspaceRecordResource } from '../api/src/access-control/workspace-resource-map.js';

/*
 * F1-C2: mapa exaustivo de recurso de registro (workspace-records) para recurso de acesso.
 * Sem padrão permissivo: todo recurso mantido pela F0 tem destino explícito.
 * F3-C5: o financeiro antigo (finance, finance-categories, finance-cost-centers) saiu do mapa — pedir destino
 * para ele responde o 410 RESOURCE_MOVED das rotas (falha fechada, nunca libera).
 */
const ESPERADO: Readonly<Record<ActiveWorkspaceRecordResource, string>> = {
  contacts: 'customers',
  products: 'products',
  deals: 'sales',
  'pos-quotes': 'sales',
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

const ACTIVE = KEPT_RESOURCES.filter((resource) => !(LEGACY_FINANCE_RESOURCES as readonly string[]).includes(resource));

describe('accessResourceFor (F1-C2)', () => {
  it('todo recurso mantido (fora o financeiro antigo) tem destino válido e nunca lança', () => {
    for (const resource of ACTIVE) {
      for (const data of [{}, { direction: 'pagar' }, { direction: null }, { direction: 42 }]) {
        expect(() => accessResourceFor(resource, data)).not.toThrow();
        expect(ACCESS_RESOURCES).toContain(accessResourceFor(resource, data));
      }
    }
  });

  it('o mapa cobre exatamente os recursos mantidos, menos o financeiro antigo (F3-C5)', () => {
    expect(Object.keys(WORKSPACE_ACCESS_RESOURCE_MAP).sort()).toEqual([...ACTIVE].sort());
    expect(ACTIVE.length).toBe(KEPT_RESOURCES.length - LEGACY_FINANCE_RESOURCES.length);
  });

  it.each(Object.entries(ESPERADO))('%s → %s', (resource, expected) => {
    expect(accessResourceFor(resource as WorkspaceRecordResource, {})).toBe(expected);
  });

  it('F3-C5: o financeiro antigo não tem destino (410 RESOURCE_MOVED), com qualquer direção', () => {
    for (const resource of LEGACY_FINANCE_RESOURCES) {
      for (const data of [{}, { direction: 'pagar' }, { direction: 'receber' }, { direction: 'out' }]) {
        expect(() => accessResourceFor(resource, data), `${resource} ${JSON.stringify(data)}`).toThrow(ResourceMovedError);
      }
    }
  });

  it('recurso fora do mapa é recusado, nunca liberado por padrão', () => {
    expect(() => accessResourceFor('inexistente' as WorkspaceRecordResource, {})).toThrow(/ACCESS_RESOURCE_UNMAPPED/u);
    expect(() => accessResourceFor('__proto__' as WorkspaceRecordResource, {})).toThrow(/ACCESS_RESOURCE_UNMAPPED/u);
  });
});
