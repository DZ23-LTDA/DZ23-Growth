import Fastify from 'fastify';

import { AccessService } from '../../api/src/access-control/access.service.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../../api/src/plugins/error-handler.js';
import { registerLegacyMigrationReportRoutes } from '../../api/src/plugins/legacy-migration-report.js';
import { InMemoryAccessRepository } from './in-memory-access.repository.js';
import { validEnv } from './env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../../api/src/access-control/access.types.js';
import type { LegacyMigrationReportReader } from '../../api/src/legacy-migration-report/legacy-migration-report.js';
import '../../api/src/plugins/auth.js';

/*
 * F2-FIX18 (item 5): app mínimo com a rota GET /api/legacy-migration-report e o controle de acesso de
 * produção (AccessService + perfis prontos em memória), para DUAS empresas do mesmo inquilino. O leitor
 * vem de fora: em memória (teste rápido) ou o do Postgres (integração, RLS de verdade). O ator vai no
 * cabeçalho x-test-actor; a empresa da sessão é a dele.
 */
export type LegacyReportActor = { id: string; companyId: string; companyRole: string; tenantRole: string; preset: PresetProfileKey };

export async function buildLegacyReportApp(tenantId: string, actors: Record<string, LegacyReportActor>, reader: LegacyMigrationReportReader): Promise<FastifyInstance> {
  const access = new InMemoryAccessRepository();
  const presetsByCompany = new Map<string, Record<PresetProfileKey, string>>();
  for (const actor of Object.values(actors)) {
    const scope = { tenantId, companyId: actor.companyId };
    let presets = presetsByCompany.get(actor.companyId);
    if (!presets) {
      presets = access.seedPresets(scope);
      presetsByCompany.set(actor.companyId, presets);
    }
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: presets[actor.preset] });
  }

  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.tenantRole, tenantId, companyId: actor.companyId, companyIds: [actor.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId,
      companyId: actor.companyId,
      tenantMembership: { tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId, companyId: actor.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [actor.companyId],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerLegacyMigrationReportRoutes(app, { reader });
  await app.ready();
  return app;
}
