import type { FastifyInstance } from 'fastify';

/**
 * F1-FIX16: o módulo PDV precisa estar ligado na empresa (409 WORKSPACE_MODULE_NOT_INSTALLED) e a
 * licença precisa incluir o PDV (403 do billing); o serviço de módulos confere os dois.
 */
export async function requirePosModule(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
): Promise<void> {
  await app.workspaceModuleAccess.assertEnabled({ tenantId: scope.tenantId, companyId: scope.companyId }, 'pos');
}
