import { successResponse } from '../../core/responses.js';
import { AuthPluginError, requirePermission, requireRecentStrongAuthentication } from '../../security/index.js';
import { resolvePlatformAggregateRepository } from './platform-aggregate.repository.js';
import { toPlatformAggregate } from './platform-aggregate.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { PlatformAggregateResponse } from './platform-aggregate.types.js';
import type { PlatformAggregateSnapshot } from './platform-aggregate.repository.js';

/**
 * Agregador multi-produto do Admin Master.
 *
 * A autorização não vem de header nem de parâmetro: exige a permissão de
 * plataforma (que só o `platform_owner` tem) **e** o papel explícito, para que
 * um dia em que a permissão seja concedida a outro papel isto continue fechado.
 */
export async function handlePlatformAggregate(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlatformAggregateResponse>> {
  requirePlatformOwner(request);
  const actorId = platformActorId(request);

  let snapshot: PlatformAggregateSnapshot;
  try {
    snapshot = await resolvePlatformAggregateRepository(app).loadSnapshot(actorId);
  } catch (error) {
    request.log.error(
      { code: 'PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE', error },
      'Multi-product aggregate could not read its sources.',
    );
    throw new PlatformAggregateError(
      'PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE',
      'A agregação multi-produto não está disponível neste ambiente.',
      503,
    );
  }

  return successResponse(toPlatformAggregate(snapshot.rows, {
    geradoEm: new Date().toISOString(),
    availability: snapshot.availability,
  }), request.id);
}

function requirePlatformOwner(request: FastifyRequest): void {
  requirePermission(request, 'platform:read', {
    tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? 'platform',
    scope: 'system',
    systemOperation: true,
  });

  if (request.authContext?.role !== 'platform_owner') {
    throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Platform owner role is required.', 403);
  }

  requireRecentStrongAuthentication(request);
}

function platformActorId(request: FastifyRequest): string {
  const actorId = request.actor?.id?.trim();
  if (!actorId) throw new AuthPluginError('AUTH_REQUIRED', 'Authentication required.', 401);
  return actorId;
}

class PlatformAggregateError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'PlatformAggregateError';
  }
}
