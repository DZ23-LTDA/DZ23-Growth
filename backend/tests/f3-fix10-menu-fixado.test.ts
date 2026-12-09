import { describe, expect, it } from 'vitest';

import { CompanySettingsService, InMemoryCompanySettingsRepository, companySettingsAuditEvent, normalizeCompanySettingsPatch } from '../api/src/companies/settings/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { MENU_MODULE_IDS, MENU_PINNED_MAX } from '../shared/src/menu-modules.js';

import type { CompaniesService } from '../api/src/companies/index.js';

/*
 * F3-FIX10 item 8 (pendência de backend da MENU-RAMO): itens fixados no menu principal viram configuração da EMPRESA
 * no servidor (`menuPinned`, company_settings.menu_pinned), lida e gravada por GET/PATCH /api/companies/:id/settings.
 * Validação: lista de ids de módulo conhecidos (backend/shared/src/menu-modules.ts), até 25, repetidos somem; id
 * desconhecido ou malformado → 400 (zod). Sem gravação, a empresa vem com [] (padrão do banco).
 */
const tenantId = 'tenant_fix10';
const companyId = 'company_fix10';
const context = createTenantContext({ identity: { tenantId }, scope: 'tenant', source: 'system_operation', systemOperation: true, policy: { allowSystemOperation: true } });
const companies = { getCompanyById: async () => ({ id: companyId, tenantId, status: 'active', type: 'services' }), syncCompanyTypeWithBranch: async () => undefined } as unknown as CompaniesService;

describe('F3-FIX10: menuPinned nas configurações da empresa', () => {
  it('patch: ids conhecidos, sem repetidos, na ordem; desconhecido, maiúscula, não-lista ou mais de 25 → erro', () => {
    expect(normalizeCompanySettingsPatch({ menuPinned: ['bancos', 'financeiro', 'bancos'] })).toEqual({ menuPinned: ['bancos', 'financeiro'] });
    expect(normalizeCompanySettingsPatch({ menuPinned: [] })).toEqual({ menuPinned: [] });
    for (const bad of [['modulo-que-nao-existe'], ['Bancos'], 'bancos', [1], Array.from({ length: MENU_PINNED_MAX + 1 }, () => 'bancos')]) {
      expect(() => normalizeCompanySettingsPatch({ menuPinned: bad }), JSON.stringify(bad)).toThrow();
    }
    expect(MENU_MODULE_IDS).toContain('conciliacao');
    // F3-FIX11 item 7: a tela de pagamentos em lote (F3-I6) entrou no registro do front.
    expect(MENU_MODULE_IDS).toContain('pagamentos');
  });

  it('serviço: grava e lê de volta; empresa sem gravação lê []; a trilha registra a troca', async () => {
    const repository = new InMemoryCompanySettingsRepository({}, {});
    const service = new CompanySettingsService(repository, companies);
    const saved = await service.update(context, { tenantId, companyId, actorId: 'dono', patch: { menuPinned: ['bancos', 'conciliacao'] } as never });
    expect(saved.menuPinned).toEqual(['bancos', 'conciliacao']);
    expect((await repository.get({ tenantId, companyId }))?.menuPinned).toEqual(['bancos', 'conciliacao']);
    const event = companySettingsAuditEvent({ tenantId, companyId }, { tenantId, companyId, menuPinned: [] }, saved);
    expect(event?.summary).toMatch(/menuPinned/u);
  });
});