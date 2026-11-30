import { describe, expect, it } from 'vitest';

import {
  businessTypeIds,
  resolveIndustryPackManifest,
  resolveBusinessNicheModuleIds,
  resolveBusinessNichePackage,
} from '../api/src/operational-onboarding/index.js';

describe('business niche onboarding packages', () => {
  it('offers only the three neutral packages of the ERP core', () => {
    expect([...businessTypeIds]).toEqual(['servicos', 'comercio', 'servicos_e_comercio']);
  });

  it('has a versioned, installable manifest for every selectable business type', () => {
    for (const businessType of businessTypeIds) {
      const manifest = resolveBusinessNichePackage(businessType);
      expect(manifest.id, businessType).toBeTruthy();
      expect(manifest.version, businessType).toBe(2);
      expect(manifest.familyName, businessType).toBeTruthy();
      expect(manifest.variationName, businessType).toBeTruthy();
      expect(manifest.intelligence.length, businessType).toBeGreaterThan(0);
      expect(resolveBusinessNicheModuleIds(businessType).length, businessType).toBeGreaterThan(0);
      const industryPack = resolveIndustryPackManifest(businessType);
      expect(industryPack.version).toBe('2.0.0');
      expect(industryPack.primaryModuleId).toBeTruthy();
      expect(industryPack.requiredModules.length).toBeGreaterThan(0);
      expect(industryPack.recommendedModules.length).toBeGreaterThan(0);
      expect(industryPack.fields.length).toBeGreaterThan(0);
      expect(industryPack.workflows.length).toBeGreaterThan(0);
      expect(industryPack.moduleIds).toEqual(expect.arrayContaining([industryPack.primaryModuleId]));
    }
  });

  it('recommends only core modules, with stock and POS for commerce', () => {
    const core = ['contacts', 'crm', 'products', 'finance', 'inbox', 'whatsapp', 'calendar', 'tasks'];
    expect(resolveBusinessNicheModuleIds('servicos')).toEqual(expect.arrayContaining(core));
    expect(resolveBusinessNicheModuleIds('servicos')).not.toContain('inventory');
    expect(resolveBusinessNicheModuleIds('comercio')).toEqual(expect.arrayContaining([...core, 'inventory', 'pos']));
    expect(resolveBusinessNicheModuleIds('servicos_e_comercio')).toEqual(expect.arrayContaining([...core, 'inventory', 'pos']));
    for (const businessType of businessTypeIds) {
      expect(resolveBusinessNicheModuleIds(businessType).filter((id) => id.startsWith('seg-'))).toEqual([]);
    }
  });

  it('keeps predictive claims tied to real operational evidence', () => {
    for (const businessType of businessTypeIds) {
      expect(resolveBusinessNichePackage(businessType).intelligence.join(' ')).toMatch(/dados disponíveis|histórico real|registros reais/iu);
    }
  });

  it('merges overlays without dropping the default manifest shape', () => {
    const base = resolveIndustryPackManifest('servicos');
    const overlay = resolveIndustryPackManifest('servicos', {
      variationName: 'Consultoria premium',
      terminology: { customer: 'cliente premium' },
      fields: ['agenda compartilhada'],
      roles: ['receptionist'],
      workflows: ['retorno VIP'],
      integrations: ['calendar-provider'],
    });

    expect(overlay.version).toBe('2.0.0');
    expect(overlay.variationName).toBe('Consultoria premium');
    expect(overlay.terminology.customer).toBe('cliente premium');
    expect(overlay.fields).toEqual(expect.arrayContaining([...base.fields, 'agenda compartilhada']));
    expect(overlay.roles).toEqual(expect.arrayContaining([...base.roles, 'receptionist']));
    expect(overlay.workflows).toEqual(expect.arrayContaining([...base.workflows, 'retorno VIP']));
    expect(overlay.integrations).toEqual(expect.arrayContaining([...base.integrations, 'calendar-provider']));
    expect(overlay.moduleIds).toEqual(base.moduleIds);
  });
});
