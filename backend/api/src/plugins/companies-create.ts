import { DrizzleAdditionalCompanyRepository } from '../companies/repositories/additional-company.repository.js';
import { handleCreateAdditionalCompany } from '../routes/companies-create/companies-create.handlers.js';
import { createAdditionalCompanyRouteSchema } from '../routes/companies-create/companies-create.schemas.js';
import { auditSinkOf } from '../audit-trail/audit-writer.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { AdditionalCompanyRepository } from '../companies/use-cases/create-additional-company.js';
import type { ConfigService } from '../config/config.service.js';

/**
 * F2-H1: `POST /api/companies/additional` (adicionar empresa no mesmo login). Junção: `app.ts` chama
 * depois de `registerAuditTrailRoutes` (usa `app.auditTrail`) e do banco (`app.database`).
 */
export async function registerCompaniesCreateRoutes(
  app: FastifyInstance,
  config: ConfigService,
  dependencies: { repository?: AdditionalCompanyRepository; audit?: AuditSink } = {},
): Promise<void> {
  const routeDependencies = {
    repository: dependencies.repository ?? new DrizzleAdditionalCompanyRepository(app.database),
    audit: dependencies.audit ?? auditSinkOf(app),
  };
  app.post('/api/companies/additional', {
    schema: createAdditionalCompanyRouteSchema,
    config: {
      rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 10), timeWindow: config.get('RATE_LIMIT_WINDOW') },
    },
  }, async (request, reply) => handleCreateAdditionalCompany(request, reply, routeDependencies));
}
