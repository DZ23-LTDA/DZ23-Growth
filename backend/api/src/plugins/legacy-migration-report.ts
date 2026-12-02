import { accessFirst } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { postgresLegacyMigrationReportReader } from '../legacy-migration-report/legacy-migration-report.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { LegacyMigrationReportReader } from '../legacy-migration-report/legacy-migration-report.js';

export type LegacyMigrationReportPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, RLS por empresa). App de teste: `inMemoryLegacyMigrationReportReader()`. */
  reader?: LegacyMigrationReportReader;
};

/**
 * F2-FIX16 (I-5): o que o corte do legado não trouxe.
 *   GET /api/legacy-migration-report   → { notMigratedCount, items: [{ resource, id, reason, label }], generatedAt }
 * Só para quem administra a empresa: sessão, RBAC `workspace:data:read` na empresa da sessão e
 * `settings.edit` no perfil de acesso (o mesmo de carregar/remover a demonstração), decidido ANTES do
 * resto (`preValidation`). A tela de Importação mostra o aviso quando `notMigratedCount > 0`.
 * Junção: `app.ts` chama `registerLegacyMigrationReportRoutes(app)` depois do controle de acesso; o
 * inventário de acesso ganha a rota (fragmento f2-importacoes).
 */
export async function registerLegacyMigrationReportRoutes(app: FastifyInstance, dependencies: LegacyMigrationReportPluginDependencies = {}): Promise<void> {
  const reader = dependencies.reader ?? postgresLegacyMigrationReportReader(app.database);

  app.get('/api/legacy-migration-report', {
    schema: {
      tags: ['imports'],
      summary: 'Registros do sistema anterior que não foram trazidos no corte do legado (contagem e lista)',
      description: 'F2-FIX16. Resposta { notMigratedCount, items: [{ resource (contacts|products|pos-commission-rules|deals|pos-quotes|contracts), id, reason, label }], generatedAt }. Exige settings.edit.',
      security: [{ bearerAuth: [] }],
    },
    preValidation: accessFirst({ resource: 'settings', action: 'edit' }),
  }, async (request) => {
    const scope = sessionScope(request);
    return successResponse(await reader.read(scope), request.id);
  });
}

function sessionScope(request: FastifyRequest): { tenantId: string; companyId: string } {
  requireAuthentication(request);
  const query = (request.query && typeof request.query === 'object' ? request.query : {}) as Record<string, unknown>;
  const requested = typeof query.companyId === 'string' && query.companyId.trim() !== '' ? query.companyId.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, requested);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}
