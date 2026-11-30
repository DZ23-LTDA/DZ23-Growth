import { successResponse } from '../../core/responses.js';
import { applyRoutePolicy } from '../../security/index.js';

import type { FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { ProtectedRoutePolicy } from '../../security/index.js';

export function applyInternalRoutePolicy(
  request: FastifyRequest,
  policy: ProtectedRoutePolicy,
  params: Record<string, string> = {},
): void {
  applyRoutePolicy(request, policy, params);
}

export function internalSuccess<TData>(
  request: FastifyRequest,
  data: TData,
): SuccessResponse<TData> {
  return successResponse(data, request.id);
}
