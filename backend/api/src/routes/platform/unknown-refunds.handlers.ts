import { z } from 'zod';

import { successResponse } from '../../core/responses.js';
import { PaymentWebhookError } from '../../payments/webhooks/payment-webhook.service.js';
import { closeUnknownRefund, listUnknownRefunds } from '../../payments/webhooks/unknown-refunds.js';
import { requirePlatformActorId, requirePlatformAdmin } from './platform.handlers.js';
import { writtenReasonSchema } from './unreleased-payments.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { UnknownRefundList } from '../../payments/webhooks/unknown-refunds.js';

const paramsSchema = z.object({ id: z.string().uuid() }).strict();
const closeSchema = z.object({ reason: writtenReasonSchema }).strict();

export async function handlePlatformUnknownRefunds(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<UnknownRefundList>> {
  requirePlatformAdmin(request);
  return successResponse(await listUnknownRefunds(app.database, requirePlatformActorId(request)), request.id);
}

export async function handlePlatformCloseUnknownRefund(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<{ id: string }>> {
  requirePlatformAdmin(request);
  const { id } = paramsSchema.parse(request.params);
  const { reason } = closeSchema.parse(request.body);
  if (!await closeUnknownRefund(app.database, requirePlatformActorId(request), id, reason)) throw new PaymentWebhookError('UNKNOWN_REFUND_NOT_FOUND');
  return successResponse({ id }, request.id);
}
