import { z } from 'zod';

import { AccountChangeRejected } from '../../auth/account-changes/account-change.service.js';
import { accountChangesFor } from '../../auth/account-changes/account-change.runtime.js';
import { successResponse } from '../../core/responses.js';
import { PublicAuthError } from '../auth/public-auth.errors.js';
import { requirePlatformActorId, requirePlatformAdmin } from './platform.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { OpenSecondFactorRequest } from '../../auth/account-changes/account-change.service.js';
import type { SuccessResponse } from '../../core/responses.js';

const paramsSchema = z.object({ id: z.string().uuid() }).strict();
const resolutionSchema = z.object({ decision: z.enum(['release', 'refuse']) }).strict();

/** Pedidos abertos de quem não reconhece o segundo fator da própria conta. */
export async function handlePlatformSecondFactorRequests(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<OpenSecondFactorRequest[]>> {
  requirePlatformAdmin(request);
  return successResponse(await accountChangesFor(app).listSecondFactorRequests(requirePlatformActorId(request)), request.id);
}

/** A decisão é só da administração master: o administrador da empresa pode ter preparado a conta. */
export async function handlePlatformSecondFactorResolve(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ resolved: true }>> {
  requirePlatformAdmin(request);
  const { id } = paramsSchema.parse(request.params);
  const { decision } = resolutionSchema.parse(request.body);
  const platformActorId = requirePlatformActorId(request);
  try {
    await accountChangesFor(app).resolveSecondFactorRequest({ id, decision, platformActorId });
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    throw new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_CLOSED', 'Este pedido já foi resolvido.');
  }
  request.log.info({ event: 'platform_second_factor_request_resolved', requestId: id, decision, platformActorId }, 'pedido de segundo fator resolvido');
  return successResponse({ resolved: true }, request.id);
}
