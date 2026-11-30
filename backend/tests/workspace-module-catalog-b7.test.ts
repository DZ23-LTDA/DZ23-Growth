import { describe, expect, it, vi } from 'vitest';

import { WorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import {
  coreWorkspaceModuleIds,
  knownWorkspaceModuleIds,
  workspaceModuleFeatureKeys,
} from '../api/src/workspace-records/workspace-module-catalog.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const emptyRecords = { list: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 100 })) };

describe('catálogo de módulos (F0-B7, auditoria da B6)', () => {
  // Percorre o catálogo: todo módulo tem a sua chave de plano, ou está na lista literal dos que
  // não passam por portão de plano (D18: todas as funções em todos os planos). Módulo novo sem uma
  // das duas falha aqui — não fica liberado em qualquer plano sem ninguém decidir.
  const MODULES_WITHOUT_PLAN_GATE = ['documents', 'financial-docs', 'fiscal', 'inventory', 'purchases'];

  it('todo módulo do catálogo tem featureKey no plano ou exceção explícita', () => {
    const missing = [...knownWorkspaceModuleIds].filter((moduleId) => !workspaceModuleFeatureKeys[moduleId]).sort();
    expect(missing).toEqual(MODULES_WITHOUT_PLAN_GATE);
    for (const moduleId of knownWorkspaceModuleIds) {
      if (MODULES_WITHOUT_PLAN_GATE.includes(moduleId)) continue;
      expect(workspaceModuleFeatureKeys[moduleId], moduleId).toMatch(/^[a-z_]+\.[a-z_]+$/u);
    }
    for (const moduleId of MODULES_WITHOUT_PLAN_GATE) expect(coreWorkspaceModuleIds.has(moduleId), moduleId).toBe(false);
  });

  // O mesmo módulo desconhecido dava 409 (NOT_INSTALLED) na checagem de acesso e 422 (UNKNOWN) na
  // troca de estado. Agora é sempre 422 WORKSPACE_MODULE_UNKNOWN.
  it('módulo fora do catálogo é 422 WORKSPACE_MODULE_UNKNOWN também na checagem de acesso', async () => {
    const access = new WorkspaceModuleAccessService(emptyRecords);
    await expect(access.assertEnabled(scope, 'modulo-inexistente', { requireExternalReadiness: false }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
    await expect(access.assertStateTransition(scope, { moduleId: 'modulo-inexistente', enabled: true }))
      .rejects.toMatchObject({ code: 'WORKSPACE_MODULE_UNKNOWN', statusCode: 422 });
  });
});
