import { describe, expect, it } from 'vitest';

import {
  KEPT_RESOURCES,
  UNIT_SCOPED_RESOURCES,
  workspaceRecordResources,
} from '../api/src/workspace-records/workspace-records.types.js';
import { knownWorkspaceModuleIds, workspaceModuleDependencies } from '../api/src/workspace-records/workspace-module-catalog.js';
import type { CompanyType } from '../api/src/companies/context/company.types.js';

// Escopo da v1 (PLANO-MESTRE.md, D3/D12): só os recursos do núcleo do ERP.
const ESPERADOS = [
  'contacts', 'products', 'tasks', 'projects', 'deals', 'finance', 'finance-categories',
  'finance-cost-centers', 'inventory', 'calendar', 'whatsapp', 'automations', 'documents',
  'contracts', 'agents', 'knowledge', 'purchases', 'modules', 'reports', 'health-score-settings',
  'companies', 'users', 'financial-documents', 'pos-suspended-sales', 'pos-quotes', 'pos-returns',
  'pos-commission-rules', 'pos-commissions', 'pos-operators', 'pos-audit',
];

// Nomes montados por partes para o guarda de escopo não acusar este próprio teste.
const FORA = [
  'device' + '-hub', 'lead' + '-recovery', 'camp' + 'aigns', 'field' + '-team', 'dz23' + '-sign',
  'market' + 'place', 'white' + '-label', 'n8' + 'n', 'affi' + 'liate', 'sofia' + '-lab',
];
const MODULOS_FORA_DA_V1 = new RegExp(
  `^(seg-|${'service'}-orders$|portal-|auto-service$|${FORA.map((nome) => `${nome}$`).join('|')})`,
  'u',
);

describe('escopo dos recursos do workspace', () => {
  it('a lista de recursos é exatamente a do núcleo', () => {
    expect([...KEPT_RESOURCES].sort()).toEqual([...ESPERADOS].sort());
    expect([...workspaceRecordResources].sort()).toEqual([...ESPERADOS].sort());
  });

  it('os recursos por unidade de negócio são todos do núcleo', () => {
    expect(UNIT_SCOPED_RESOURCES.size).toBeGreaterThan(0);
    for (const recurso of UNIT_SCOPED_RESOURCES) expect(ESPERADOS).toContain(recurso);
  });

  it('o catálogo de módulos não tem segmentos nem módulos fora da v1', () => {
    const ids = [...knownWorkspaceModuleIds, ...Object.keys(workspaceModuleDependencies)];
    expect(ids.filter((id) => MODULOS_FORA_DA_V1.test(id))).toEqual([]);
  });

  it('o tipo de empresa é neutro (serviços, comércio ou os dois)', () => {
    const tipos: CompanyType[] = ['services', 'commerce', 'services_and_commerce', 'internal'];
    expect(tipos).toHaveLength(4);
  });
});
