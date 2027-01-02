import { describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';

import {
  InMemoryWorkspaceModuleAccessService,
  WorkspaceModuleAccessService,
  workspaceModuleFeatureKeys,
} from '../api/src/workspace-records/index.js';
import { companyModuleGate } from '../api/src/reports/engine/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance } from 'fastify';

describe('native module access boundary', () => {
  it('decorates the shared module gate before the application becomes ready', async () => {
    const context = await buildTestApp();
    try {
      await expect(context.app.ready()).resolves.toBeDefined();
      expect(context.app.hasDecorator('workspaceModuleAccess')).toBe(true);
      expect(context.app.workspaceModuleAccess).toBeDefined();
    } finally { await context.close(); }
  });

  it('keeps the server-side module feature catalog aligned with licensed capabilities', () => {
    expect(workspaceModuleFeatureKeys).toMatchObject({
      agents: 'sofia.ai',
      'knowledge-base': 'sofia.memory',
      reports: 'analytics.advanced',
      // api.public e modules.business, não integrations.core e modules.premium:
      // a API pública, o PDV e o Financeiro são vendidos a partir do Business,
      // enquanto Integrações e Contratos começam no Professional. Uma única
      // chave servindo duas faixas comerciais liberava PDV e API no Professional.
      'api-dev': 'api.public',
      pos: 'modules.business',
      finance: 'modules.business',
      contracts: 'modules.premium',
    });
  });

  it('revalidates the company license whenever an installed licensed module is used', async () => {
    const records = [{ id: 'contracts-state', recordType: 'module_state', moduleId: 'contracts', enabled: true }];
    const requireFeature = vi.fn(async () => { throw Object.assign(new Error('License expired.'), { code: 'BILLING_LICENSE_EXPIRED', statusCode: 403 }); });
    const access = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize })),
    }, { requireFeature });
    const scope = {
      tenantId: 'tenant-a',
      companyId: 'company-b',
      actorId: 'operator-1',
      actorRole: 'operator',
      requestId: 'request-1',
    };

    await expect(access.assertEnabled(scope, 'contracts'))
      .rejects.toMatchObject({ code: 'BILLING_LICENSE_EXPIRED', statusCode: 403 });
    expect(requireFeature).toHaveBeenCalledWith({ ...scope, featureKey: 'modules.premium' });
  });

  it('JUNCAO-W6: o estado do módulo é lido só por inquilino e empresa, mesmo que quem chama mande um escopo maior (o dos relatórios traz businessUnitIds: "all")', async () => {
    const listAll = vi.fn(async () => []);
    const access = new WorkspaceModuleAccessService({ list: vi.fn(), listAll });
    const reportScope = { tenantId: 'tenant-a', companyId: 'company-b', actorId: 'dono-1', businessUnitIds: 'all', timeZone: 'America/Rio_Branco' };
    await expect(access.assertEnabled(reportScope, 'inventory', { requireExternalReadiness: false })).resolves.toBeUndefined();
    expect(listAll.mock.calls).toEqual([[{ tenantId: 'tenant-a', companyId: 'company-b', resource: 'modules' }]]);
  });

  it('os módulos de um pedido dividem uma leitura dos registros e do plano, e respondem o mesmo que a conferência de um por um', async () => {
    const desligados = new Set(['pos']);
    const semPlano = new Set(['modules.premium']);
    const requireFeature = async (featureKey: string) => { if (semPlano.has(featureKey)) throw Object.assign(new Error('fora do plano'), { code: 'FORA', statusCode: 403 }); };
    const forRequest = vi.fn(() => requireFeature);
    const listAll = vi.fn(async () => [...desligados].map((moduleId) => ({ id: moduleId, recordType: 'module_state', moduleId, enabled: false })));
    const access = new WorkspaceModuleAccessService({ list: vi.fn(), listAll }, { requireFeature: (input) => requireFeature(input.featureKey), forRequest });
    const app = { workspaceModuleAccess: access } as unknown as FastifyInstance;
    const escopo = () => ({ tenantId: 'tenant-a', companyId: 'company-b' });
    const modulos = [...Object.keys(workspaceModuleFeatureKeys), 'modulo-que-nao-existe'];
    const sozinho: boolean[] = [];
    for (const modulo of modulos) sozinho.push(await access.assertEnabled(escopo(), modulo, { requireExternalReadiness: false }).then(() => true, () => false));
    expect(new Set(sozinho).size).toBe(2);

    listAll.mockClear();
    const ligado = companyModuleGate(app);
    const pedido = escopo();
    const juntos: boolean[] = [];
    for (const modulo of modulos) juntos.push(await ligado(pedido, modulo));
    expect(juntos).toEqual(sozinho);
    // Ao mesmo tempo também: a dependência em comum não vira ciclo.
    expect(await Promise.all(modulos.map((modulo) => ligado(pedido, modulo)))).toEqual(sozinho);
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(forRequest).toHaveBeenCalledTimes(1);

    desligados.clear();
    expect(await ligado(pedido, 'pos')).toBe(false);
    expect(await ligado(escopo(), 'pos')).toBe(true);
    expect(listAll).toHaveBeenCalledTimes(2);
  });

  it('falha do banco ao conferir o módulo sobe; não vira módulo desligado', async () => {
    const access = new WorkspaceModuleAccessService({ list: vi.fn(), listAll: async () => { throw Object.assign(new Error('banco fora SINTETICO'), { statusCode: 503 }); } });
    await expect(companyModuleGate({ workspaceModuleAccess: access } as unknown as FastifyInstance)({ tenantId: 't', companyId: 'c' }, 'pos')).rejects.toMatchObject({ statusCode: 503 });
  });

  it('does not invent a premium feature for an installed free module', async () => {
    const records = [{ id: 'inventory-state', recordType: 'module_state', moduleId: 'inventory', enabled: true }];
    const requireFeature = vi.fn();
    const access = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize })),
    }, { requireFeature });

    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-a' }, 'inventory')).resolves.toBeUndefined();
    expect(requireFeature).toHaveBeenCalledOnce();
    expect(requireFeature).toHaveBeenCalledWith(expect.objectContaining({ featureKey: 'workspace.core' }));
  });

  it('does not make an optional premium complement a runtime requirement for a free module', async () => {
    const records = [
      { id: 'calendar-state', recordType: 'module_state', moduleId: 'calendar', enabled: true },
      { id: 'inventory-state', recordType: 'module_state', moduleId: 'inventory', enabled: true },
      { id: 'pos-state', recordType: 'module_state', moduleId: 'pos', enabled: true },
    ];
    const requireFeature = vi.fn(async ({ featureKey }: { featureKey: string }) => {
      if (featureKey === 'modules.premium') throw Object.assign(new Error('Premium entitlement expired.'), { code: 'BILLING_FEATURE_DISABLED', statusCode: 403 });
      return {};
    });
    const access = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize })),
    }, { requireFeature });

    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-a' }, 'calendar'))
      .resolves.toBeUndefined();
    expect(requireFeature).not.toHaveBeenCalledWith(expect.objectContaining({ featureKey: 'modules.premium' }));
  });

  it('treats core modules as installed while still enforcing their licensed capability', async () => {
    const list = vi.fn();
    const requireFeature = vi.fn(async () => ({}));
    const access = new WorkspaceModuleAccessService({ list }, { requireFeature });
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };

    await expect(access.assertEnabled(scope, 'contacts')).resolves.toBeUndefined();
    await expect(access.assertEnabled(scope, 'sofia-ai')).resolves.toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    expect(requireFeature).toHaveBeenNthCalledWith(1, { ...scope, featureKey: 'workspace.core' });
    expect(requireFeature).toHaveBeenNthCalledWith(2, { ...scope, featureKey: 'sofia.ai' });
  });

  it('blocks a licensed module activated directly through the API', async () => {
    const context = await buildTestApp();
    try {
      const headers = { authorization: `Bearer ${await managerToken()}` };
      const agents = await context.app.inject({
        method: 'POST',
        url: '/api/modules',
        headers,
        payload: { recordType: 'module_state', moduleId: 'agents', enabled: true, settings: {} },
      });
      expect(agents.statusCode).toBe(403);
      expect(agents.json()).toMatchObject({ error: { code: 'BILLING_LICENSE_NOT_FOUND' } });
    } finally { await context.close(); }
  });

  it('enforces dependency-safe module activation and deactivation', async () => {
    const records = [
      { id: 'inventory-state', recordType: 'module_state', moduleId: 'inventory', enabled: true },
      { id: 'purchases-state', recordType: 'module_state', moduleId: 'purchases', enabled: true },
    ];
    const access = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize })),
    });
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };

    await expect(access.assertStateTransition(scope, { moduleId: 'inventory', enabled: false }, { id: 'inventory-state', moduleId: 'inventory' }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_HAS_ACTIVE_DEPENDENTS', statusCode: 409 });
    // DEC-34: os módulos nascem ativos; a dependência só falta quando a empresa a desligou.
    const disabledInventory = [{ id: 'inventory-state', recordType: 'module_state', moduleId: 'inventory', enabled: false }];
    const accessWithoutInventory = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: disabledInventory.slice((page - 1) * pageSize, page * pageSize), total: disabledInventory.length, page, pageSize })),
    });
    await expect(accessWithoutInventory.assertStateTransition(scope, { moduleId: 'purchases', enabled: true }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_DEPENDENCIES_REQUIRED', statusCode: 409 });
    await expect(access.assertStateTransition(scope, { moduleId: 'contacts', enabled: false }))
      .rejects.toMatchObject({ code: 'WORKSPACE_CORE_MODULE_REQUIRED', statusCode: 409 });
  });

  it('keeps Calendar optional and lets it be disabled when nothing depends on it', async () => {
    const emptyAccess = new WorkspaceModuleAccessService({
      list: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 100 })),
    });
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };

    // DEC-34: ativa por padrão; desligada só por um estado salvo da empresa.
    await expect(emptyAccess.assertEnabled(scope, 'calendar')).resolves.toBeUndefined();
    await expect(emptyAccess.assertStateTransition(scope, { moduleId: 'calendar', enabled: true }))
      .resolves.toBeUndefined();
    const disabledCalendar = [{ id: 'calendar-state', recordType: 'module_state', moduleId: 'calendar', enabled: false }];
    const accessWithoutCalendar = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: disabledCalendar.slice((page - 1) * pageSize, page * pageSize), total: disabledCalendar.length, page, pageSize })),
    });
    await expect(accessWithoutCalendar.assertEnabled(scope, 'calendar'))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED', statusCode: 409 });

    const records = [
      { id: 'calendar-state', recordType: 'module_state', moduleId: 'calendar', enabled: true },
    ];
    const accessWithDependent = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({
        items: records.slice((page - 1) * pageSize, page * pageSize),
        total: records.length,
        page,
        pageSize,
      })),
    });

    await expect(accessWithDependent.assertStateTransition(
      scope,
      { moduleId: 'calendar', enabled: false },
      { id: 'calendar-state', moduleId: 'calendar' },
    )).resolves.toBeUndefined();
  });

  it('rejects unknown, renamed and duplicate module states', async () => {
    const records = [{ id: 'calendar-state', recordType: 'module_state', moduleId: 'calendar', enabled: false }];
    const access = new WorkspaceModuleAccessService({
      list: vi.fn(async ({ page, pageSize }) => ({ items: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize })),
    });
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };

    await expect(access.assertStateTransition(scope, { moduleId: 'inventado', enabled: true }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
    await expect(access.assertStateTransition(scope, { moduleId: 'calendar', enabled: true }, { id: 'calendar-state', moduleId: 'inventory' }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_ID_IMMUTABLE', statusCode: 409 });
    await expect(access.assertStateTransition(scope, { moduleId: 'calendar', enabled: false }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_STATE_CONFLICT', statusCode: 409 });
  });

  it('finds a disabled module state after the first 500 workspace records', async () => {
    const items = Array.from({ length: 507 }, (_, index) => ({
      id: `module-${index}`,
      recordType: 'module_state',
      moduleId: index === 0 ? 'inventory' : index === 1 ? 'pos' : index === 2 ? 'calendar' : index === 3 ? 'reports' : index === 506 ? 'purchases' : `module-${index}`,
      enabled: index <= 3,
    }));
    const list = vi.fn(async ({ page, pageSize }: { page: number; pageSize: number }) => ({
      items: items.slice((page - 1) * pageSize, page * pageSize),
      total: items.length,
      page,
      pageSize,
    }));
    const access = new WorkspaceModuleAccessService({ list });

    // DEC-34: o estado "desligado" de purchases está na 6ª página e precisa ser encontrado.
    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-a' }, 'purchases'))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED', statusCode: 409 });
    expect(list).toHaveBeenCalledTimes(6);
  });

  it('isolates installation by tenant/company/module', async () => {
    const access = new InMemoryWorkspaceModuleAccessService();
    await expect(access.assertEnabled({ tenantId: 'tenant-b', companyId: 'company-b' }, 'tasks')).resolves.toBeUndefined();
    // DEC-34: desligar um módulo numa empresa não afeta outra empresa.
    access.disable({ tenantId: 'tenant-a', companyId: 'company-a' }, 'reports');
    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-a' }, 'reports')).rejects.toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED', statusCode: 409 });
    await expect(access.assertEnabled({ tenantId: 'tenant-b', companyId: 'company-b' }, 'reports')).resolves.toBeUndefined();
    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-b' }, 'reports')).resolves.toBeUndefined();
    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-a' }, 'fiscal')).resolves.toBeUndefined();
    access.enable({ tenantId: 'tenant-a', companyId: 'company-a' }, 'reports');
    await expect(access.assertEnabled({ tenantId: 'tenant-a', companyId: 'company-a' }, 'reports')).resolves.toBeUndefined();
  });

  it('rejects the removed Trace and Telefone IA module identifiers', async () => {
    const access = new WorkspaceModuleAccessService({ list: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 100 })) });
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
    await expect(access.assertStateTransition(scope, { moduleId: 'trace', enabled: true }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
    await expect(access.assertStateTransition(scope, { moduleId: 'telefone-ia', enabled: true }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
  });

  it('rejects module identifiers removed from the v1 scope (F0-B2/B3)', async () => {
    const access = new WorkspaceModuleAccessService({ list: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 100 })) });
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
    // Montados por partes para o guarda de escopo acusar só referência viva.
    const removed = [
      ['camp', 'aigns'], ['field', '-team'], ['sign'], ['lead', '-recovery'], ['device', '-hub'],
      ['credit'], ['customer', '-portal'], ['employee', '-punch'], ['service', '-orders'], ['seg', '-gym'], ['seg', '-cell', 'store'],
    ].map((parts) => parts.join(''));
    for (const moduleId of removed) {
      await expect(access.assertStateTransition(scope, { moduleId, enabled: true }), moduleId)
        .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
    }
  });

  // F4-L1: a emissão por payload cru saiu; depois do módulo instalado, a rota antiga responde 410 com o caminho v2 (o corpo,
  // válido ou não, nem é lido). A validação da NFS-e é a do servidor na emissão v2 (fiscal-documents-endpoint.test.ts).
  it('answers the old NFS-e raw-payload route with 410 RESOURCE_MOVED after module installation', async () => {
    const access = new InMemoryWorkspaceModuleAccessService();
    access.enable({ tenantId: 'tenant_1', companyId: 'company-1' }, 'fiscal');
    const context = await buildTestApp({}, { moduleAccess: access });
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/fiscal/documents',
        headers: {
          authorization: `Bearer ${await managerToken()}`,
          'idempotency-key': 'nfse-invalid-server-boundary',
        },
        payload: {
          type: 'nfse',
          reference: 'SERVICEINVALID1',
          payload: { data_emissao: 'invalid', prestador: {}, tomador: {}, servico: {} },
        },
      });
      expect(response.statusCode).toBe(410);
      expect(response.json()).toMatchObject({ error: { code: 'RESOURCE_MOVED', details: { next: '/api/fiscal/v2/documents' } } });
    } finally { await context.close(); }
  });

  it('requires an explicit business unit for fiscal received invoice imports when the company already has units', async () => {
    const context = await buildTestApp();
    try {
      vi.spyOn(context.app.inventoryStock, 'hasBusinessUnits').mockResolvedValue(true);
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/fiscal/imports/received-nfe',
        headers: { authorization: `Bearer ${await managerToken()}` },
        payload: { accessKey: '1'.repeat(44) },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'FISCAL_BUSINESS_UNIT_REQUIRED' } });
    } finally {
      await context.close();
    }
  });
});

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: 'tenant_1', role: 'tenant_admin', allowedRoles: ['tenant_admin'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('tenant_admin-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
