import { z } from 'zod';

import { AccountChangeRejected } from '../../auth/account-changes/account-change.service.js';
import { accountChangesFor } from '../../auth/account-changes/account-change.runtime.js';
import { successResponse } from '../../core/responses.js';
import { PublicAuthError } from '../auth/public-auth.errors.js';
import { listUserCompanyNames } from '../auth/public-auth.handlers.js';
import { requirePlatformActorId, requirePlatformAdmin } from './platform.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccountChangeRejection, OpenSecondFactorRequest } from '../../auth/account-changes/account-change.service.js';
import type { SuccessResponse } from '../../core/responses.js';

const paramsSchema = z.object({ id: z.string().uuid() }).strict();
/** O motivo fica no histórico: e-mail, telefone, documento e código não entram nele. */
const SENSITIVE_TEXT = /@|\d{6,}|\d{3}\.\d{3}\.\d{3}|\d{4}[-\s]\d{4}/u;
const reason = z.string().trim().min(10).max(500).refine((text) => !SENSITIVE_TEXT.test(text), {
  message: 'Não escreva e-mail, telefone, documento nem código no motivo.',
});
const resolutionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('release'), reason, identityCheck: z.enum(['phone_call', 'video_call', 'in_person']) }).strict(),
  z.object({ decision: z.literal('refuse'), reason }).strict(),
]);

export type PlatformSecondFactorRequest = OpenSecondFactorRequest & { companies: string[] };

/** Pedidos abertos de quem não reconhece o segundo fator da própria conta, com a empresa e o contato para conferir. */
export async function handlePlatformSecondFactorRequests(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformSecondFactorRequest[]>> {
  requirePlatformAdmin(request);
  const requests = await accountChangesFor(app).listSecondFactorRequests(requirePlatformActorId(request));
  const tenantId = request.membershipContext?.tenantId ?? '';
  return successResponse(await Promise.all(requests.map(async (item) => ({
    ...item, companies: await listUserCompanyNames(app, item.userId, tenantId),
  }))), request.id);
}

/** A decisão é só da administração master. */
export async function handlePlatformSecondFactorResolve(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ resolved: true }>> {
  requirePlatformAdmin(request);
  const { id } = paramsSchema.parse(request.params);
  const resolution = resolutionSchema.parse(request.body);
  const platformActorId = requirePlatformActorId(request);
  try {
    await accountChangesFor(app).resolveSecondFactorRequest({ id, platformActorId, ...resolution });
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    throw resolutionError(error.reason);
  }
  request.log.info({
    event: 'platform_second_factor_request_resolved', requestId: id, decision: resolution.decision, platformActorId,
  }, 'pedido de segundo fator resolvido');
  return successResponse({ resolved: true }, request.id);
}

function resolutionError(rejection: AccountChangeRejection): PublicAuthError {
  if (rejection === 'own_request') return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_OWN', 'Outra pessoa da administração precisa decidir este pedido.');
  if (rejection === 'request_outdated') {
    return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_OUTDATED', 'A verificação desta conta mudou depois do pedido. Este pedido não pode mais ser liberado.');
  }
  return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_CLOSED', 'Este pedido já foi resolvido, cancelado ou venceu.');
}