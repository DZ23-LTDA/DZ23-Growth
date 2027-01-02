import { z } from 'zod';

import { listUnreleasedPayments } from '../../billing/webhooks/pending-billing-notices.js';
import { successResponse } from '../../core/responses.js';
import { requirePlatformActorId, requirePlatformAdmin } from './platform.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { UnreleasedPaymentsPage } from '../../billing/webhooks/pending-billing-notices.js';
import type { SuccessResponse } from '../../core/responses.js';

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).strict();
const paramsSchema = z.object({ id: z.string().regex(/^evt_[A-Za-z0-9_]{1,200}$/u) }).strict();
/** O motivo fica no histórico: e-mail, telefone e documento não entram nele. */
export const writtenReasonSchema = z.string().trim().min(3).max(500).refine((text) => !/@|\d{6,}|\d{3}\.\d{3}\.\d{3}|\d{4}[-\s]\d{4}/u.test(text), {
  message: 'Não escreva e-mail, telefone nem documento no motivo.',
});
const closeSchema = z.object({ outcome: z.enum(['refunded', 'closed']), reason: writtenReasonSchema }).strict();

export async function handlePlatformUnreleasedPayments(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<UnreleasedPaymentsPage>> {
  requirePlatformAdmin(request);
  return successResponse(await listUnreleasedPayments(app.database, requirePlatformActorId(request), listQuerySchema.parse(request.query)), request.id);
}

export async function handlePlatformCloseUnreleasedPayment(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ id: string; outcome: 'refunded' | 'closed' }>> {
  requirePlatformAdmin(request);
  const { id } = paramsSchema.parse(request.params);
  const input = closeSchema.parse(request.body);
  await app.billing.webhooks.closeUnreleasedPayment(id, input, { requestId: request.id, actorId: requirePlatformActorId(request) });
  return successResponse({ id, outcome: input.outcome }, request.id);
}
