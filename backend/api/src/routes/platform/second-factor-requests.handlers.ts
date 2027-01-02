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

export const secondFactorRequestParamsSchema = z.object({ id: z.string().uuid() }).strict();
const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
/** O motivo fica no histórico: e-mail, telefone, documento e código não entram nele. */
const SENSITIVE_TEXT = /@|\d{6,}|\d{3}\.\d{3}\.\d{3}|\d{4}[-\s]\d{4}/u;
const reason = z.string().trim().min(10).max(500).refine((text) => !SENSITIVE_TEXT.test(text), {
  message: 'Não escreva e-mail, telefone, documento nem código no motivo.',
});
export const resolutionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('release'), reason, identityCheck: z.enum(['phone_call', 'video_call', 'in_person']) }).strict(),
  // Sem dizer por que recusou, vale a opção que faz esperar.
  z.object({ decision: z.literal('refuse'), reason, refusal: z.enum(['not_confirmed', 'not_recognized']).default('not_confirmed') }).strict(),
]);

/** companies null: a consulta das empresas falhou; o pedido aparece assim mesmo. */
export type PlatformSecondFactorRequest = OpenSecondFactorRequest & { companies: string[] | null };

/** Pedidos abertos de quem não reconhece o segundo fator da própria conta, com a empresa e o contato para conferir. */
export async function handlePlatformSecondFactorRequests(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformSecondFactorRequest[]>> {
  requirePlatformAdmin(request);
  const { page, pageSize } = listQuerySchema.parse(request.query);
  // Um a mais só para saber se há outra página.
  const found = await accountChangesFor(app).listSecondFactorRequests(
    requirePlatformActorId(request), { limit: pageSize + 1, offset: (page - 1) * pageSize },
  );
  const tenantId = request.membershipContext?.tenantId ?? '';
  const requests = await Promise.all(found.slice(0, pageSize).map(async (item) => ({
    ...item,
    companies: await listUserCompanyNames(app, item.userId, tenantId).catch((error: unknown) => {
      request.log.error({ event: 'platform_second_factor_request_companies_failed', userId: item.userId, err: error }, 'empresas de quem pediu não consultadas');
      return null;
    }),
  })));
  return successResponse(requests, request.id, { page, pageSize, hasMore: found.length > pageSize });
}

/** A decisão é só da administração master. */
export async function handlePlatformSecondFactorResolve(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ resolved: true }>> {
  requirePlatformAdmin(request);
  const { id } = secondFactorRequestParamsSchema.parse(request.params);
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

export function resolutionError(rejection: AccountChangeRejection): PublicAuthError {
  if (rejection === 'own_request') return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_OWN', 'Outra pessoa da administração precisa decidir este pedido.');
  if (rejection === 'request_outdated') {
    return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_OUTDATED', 'A verificação desta conta mudou depois do pedido. Este pedido não pode mais ser liberado.');
  }
  if (rejection === 'request_answered') {
    return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_ANSWERED', 'A pessoa usou o código da verificação depois deste pedido. Ele foi cancelado e nada mudou na conta.');
  }
  return new PublicAuthError('AUTH_SECOND_FACTOR_REQUEST_CLOSED', 'Este pedido já foi resolvido, cancelado ou venceu.');
}