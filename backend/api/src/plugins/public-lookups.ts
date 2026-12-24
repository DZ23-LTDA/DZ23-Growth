import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { lookupOpenFoodFacts } from '../public-lookups/open-food-facts.lookup.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

const paramsSchema = z.object({ code: z.string().trim().min(8).max(24) });
const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });

export async function registerPublicLookupRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const rateLimit = { rateLimit: { max: Math.min(config.env.RATE_LIMIT_MAX, 30), timeWindow: config.env.RATE_LIMIT_WINDOW } };
  app.get('/api/public-lookups/barcodes/:code', {
    config: rateLimit,
    schema: {
      tags: ['Public lookups'],
      summary: 'Consulta produto por GTIN no Open Food Facts',
      security: [{ bearerAuth: [] }],
      params: { type: 'object', additionalProperties: false, required: ['code'], properties: { code: { type: 'string', minLength: 8, maxLength: 24 } } },
      querystring: { type: 'object', additionalProperties: false, properties: { companyId: { type: 'string', minLength: 1 } } }, ...documentQuery(querySchema), ...documentParams(paramsSchema),
    },
  }, async (request) => {
    requireAuthentication(request);
    const { companyId } = querySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    const { code } = paramsSchema.parse(request.params);
    return successResponse(await lookupOpenFoodFacts(code), request.id);
  });
}
