import { InternalNetworkError } from './internal-network.errors.js';

import type { FastifyRequest } from 'fastify';
import type { InternalNetworkSource } from './internal-network.types.js';

export function requireInternalNetwork(request: FastifyRequest): InternalNetworkSource {
  const result = request.server.internalNetworkPolicy.validateRequest(request);

  if (!result.valid || !result.source) {
    throw new InternalNetworkError(
      result.errorCode ?? 'INTERNAL_NETWORK_FORBIDDEN',
      messageForError(result.errorCode),
    );
  }

  request.internalNetworkSource = result.source;

  return result.source;
}

function messageForError(code: string | undefined): string {
  if (code === 'INTERNAL_NETWORK_INVALID_IP') {
    return 'Internal route source IP is invalid.';
  }

  if (code === 'INTERNAL_NETWORK_UNTRUSTED_PROXY') {
    return 'Internal route proxy is not trusted.';
  }

  return 'Internal route source network is not allowed.';
}
