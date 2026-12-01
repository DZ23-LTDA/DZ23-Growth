import { describe, expect, it } from 'vitest';

import { CompanySettingsService, InMemoryCompanySettingsRepository } from '../api/src/companies/settings/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type { CompaniesService } from '../api/src/companies/index.js';

/*
 * F1-FIX1 item 3: o ramo (company_settings) e o tipo (companies.type) são gravados juntos, numa
 * transação só. Se a escrita do tipo falhar, nada fica gravado (o ramo antigo continua).
 * No Postgres real: f1fix1-guardas.integration.test.ts.
 */
const tenantId = 'tenant_fix1';
const companyId = 'company_fix1';
const context = createTenantContext({
  identity: { tenantId },
  scope: 'tenant',
  source: 'system_operation',
  systemOperation: true,
  policy: { allowSystemOperation: true },
});

function companiesStub(syncFails: boolean): CompaniesService {
  return {
    getCompanyById: async () => ({ id: companyId, tenantId, status: 'active', type: 'services' }),
    syncCompanyTypeWithBranch: async () => {
      if (syncFails) throw new Error('COMPANY_TYPE_WRITE_FAILED');
      return undefined;
    },
  } as unknown as CompaniesService;
}

describe('ramo e tipo da empresa na mesma transação (F1-FIX1)', () => {
  it('se a escrita do tipo falhar, o ramo não fica gravado', async () => {
    const repository = new InMemoryCompanySettingsRepository({}, {
      syncCompanyType: async () => {
        throw new Error('COMPANY_TYPE_WRITE_FAILED');
      },
    });
    const service = new CompanySettingsService(repository, companiesStub(true));

    await expect(service.update(context, {
      tenantId, companyId, actorId: 'user-1', patch: { businessBranch: 'comercio', businessSubtype: 'varejo' },
    })).rejects.toThrow('COMPANY_TYPE_WRITE_FAILED');

    expect(await repository.get({ tenantId, companyId })).toBeUndefined();
  });

  it('com as duas escritas certas, grava o ramo e o tipo pelo mesmo repositório (uma chamada só)', async () => {
    const written: Array<{ tenantId: string; companyId: string; branch: string }> = [];
    const repository = new InMemoryCompanySettingsRepository({}, {
      syncCompanyType: async (input) => {
        written.push(input);
      },
    });
    const service = new CompanySettingsService(repository, companiesStub(true));

    const saved = await service.update(context, {
      tenantId, companyId, actorId: 'user-1', patch: { businessBranch: 'servicos' },
    });

    expect(saved).toMatchObject({ businessBranch: 'servicos' });
    expect(written).toEqual([{ tenantId, companyId, branch: 'servicos' }]);
  });

  it('PATCH sem ramo não mexe no tipo', async () => {
    const written: unknown[] = [];
    const repository = new InMemoryCompanySettingsRepository({}, { syncCompanyType: async (input) => { written.push(input); } });
    const service = new CompanySettingsService(repository, companiesStub(true));

    await service.update(context, { tenantId, companyId, actorId: 'user-1', patch: { tradeName: 'Loja Teste' } });

    expect(written).toEqual([]);
  });
});
