import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryWorkspaceModuleAccessService,
  WorkspaceModuleAccessService,
} from '../api/src/workspace-records/index.js';
import { knownWorkspaceModuleIds } from '../api/src/workspace-records/workspace-module-catalog.js';

// DEC-34 (F0-B6): todos os módulos da v1 nascem ativos. O que limita é o plano (requireFeature) e a
// prontidão das integrações obrigatórias; a empresa ainda pode desligar um módulo opcional.
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const repo = (records: Array<Record<string, unknown>>) => ({
  list: vi.fn(async ({ page, pageSize }: { page: number; pageSize: number }) => ({
    items: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pageSize,
  })),
});

describe('módulos da v1 ativos por padrão', () => {
  it('libera todo módulo do catálogo numa empresa sem nenhum estado salvo', async () => {
    const requireFeature = vi.fn(async () => ({}));
    const access = new WorkspaceModuleAccessService(repo([]), { requireFeature });
    for (const moduleId of knownWorkspaceModuleIds) {
      await expect(access.assertEnabled(scope, moduleId, { requireExternalReadiness: false }), moduleId).resolves.toBeUndefined();
    }
  });

  it('continua cobrando o plano de um módulo ativo por padrão', async () => {
    const requireFeature = vi.fn(async ({ featureKey }: { featureKey: string }) => {
      if (featureKey === 'modules.business') throw Object.assign(new Error('Plano sem PDV.'), { code: 'BILLING_FEATURE_DISABLED', statusCode: 403 });
      return {};
    });
    const access = new WorkspaceModuleAccessService(repo([]), { requireFeature });
    await expect(access.assertEnabled(scope, 'pos')).rejects.toMatchObject({ code: 'BILLING_FEATURE_DISABLED', statusCode: 403 });
  });

  it('continua exigindo a integração obrigatória (fiscal sem Focus NFe)', async () => {
    const access = new WorkspaceModuleAccessService(repo([]), { requireFeature: vi.fn(async () => ({})) });
    await expect(access.assertEnabled(scope, 'fiscal')).rejects.toMatchObject({ code: 'WORKSPACE_MODULE_CONFIGURATION_REQUIRED' });
  });

  it('respeita um módulo opcional desligado pela empresa', async () => {
    const access = new WorkspaceModuleAccessService(repo([
      { id: 'calendar-state', recordType: 'module_state', moduleId: 'calendar', enabled: false },
    ]));
    await expect(access.assertEnabled(scope, 'calendar')).rejects.toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED', statusCode: 409 });
  });

  it('não libera id fora do catálogo', async () => {
    const access = new WorkspaceModuleAccessService(repo([]));
    // F0-B7: id fora do catálogo é sempre 422 WORKSPACE_MODULE_UNKNOWN (antes, aqui, 409 NOT_INSTALLED).
    await expect(access.assertEnabled(scope, 'modulo-inexistente')).rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
  });

  it('conta os módulos ativos por padrão como dependentes ao desligar', async () => {
    const access = new WorkspaceModuleAccessService(repo([]));
    await expect(access.assertStateTransition(scope, { moduleId: 'inventory', enabled: false }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_HAS_ACTIVE_DEPENDENTS' });
  });

  it('o serviço em memória segue a mesma regra', async () => {
    const access = new InMemoryWorkspaceModuleAccessService();
    await expect(access.assertEnabled(scope, 'inventory')).resolves.toBeUndefined();
    access.disable(scope, 'inventory');
    await expect(access.assertEnabled(scope, 'inventory')).rejects.toMatchObject({ code: 'WORKSPACE_MODULE_NOT_INSTALLED' });
    // F0-B7: id fora do catálogo é sempre 422 WORKSPACE_MODULE_UNKNOWN (antes, aqui, 409 NOT_INSTALLED).
    await expect(access.assertEnabled(scope, 'modulo-inexistente')).rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
  });
});
