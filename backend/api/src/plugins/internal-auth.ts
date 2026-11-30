import {
  InternalServiceAuthError,
  InternalServiceAuthProvider,
} from '../security/index.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { InternalServiceIdentity } from '../security/index.js';

declare module 'fastify' {
  interface FastifyRequest {
    isInternalService: boolean;
    internalService: InternalServiceIdentity | undefined;
  }
}

export async function registerInternalAuthPlugin(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const provider = InternalServiceAuthProvider.fromConfig(config);

  app.decorateRequest('isInternalService', false);
  app.decorateRequest('internalService', undefined);

  app.addHook('onRequest', async (request) => {
    request.isInternalService = false;
    request.internalService = undefined;

    if (!request.headers['x-internal-service-token']) {
      return;
    }

    const validation = provider.authenticate(request);
    if (!validation.valid || !validation.identity) {
      throw errorFromValidation(validation.errorCode);
    }

    // F0-D8b: serviço com token próprio só chama as rotas da sua lista.
    const allowedRoutes = validation.identity.allowedRoutes;
    if (allowedRoutes && !allowedRoutes.includes(`${request.method} ${request.routeOptions?.url ?? ''}`)) {
      throw new InternalServiceAuthError('INTERNAL_SERVICE_ROUTE_NOT_ALLOWED', 'Internal service is not allowed on this route.', 403);
    }

    request.isInternalService = true;
    request.internalService = validation.identity;
  });
}

function errorFromValidation(errorCode?: string): InternalServiceAuthError {
  if (errorCode === 'INTERNAL_SERVICE_NOT_ALLOWED') {
    return new InternalServiceAuthError(
      'INTERNAL_SERVICE_NOT_ALLOWED',
      'Internal service is not allowed.',
      403,
    );
  }

  if (errorCode === 'INTERNAL_SERVICE_INVALID_TOKEN') {
    return new InternalServiceAuthError(
      'INTERNAL_SERVICE_INVALID_TOKEN',
      'Invalid internal service token.',
    );
  }

  return new InternalServiceAuthError(
    'INTERNAL_SERVICE_AUTH_REQUIRED',
    'Internal service authentication is required.',
  );
}
