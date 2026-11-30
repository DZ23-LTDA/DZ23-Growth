import { timingSafeEqual } from 'node:crypto';

import { isUnsafeInternalServiceToken } from '../../config/internal-service-token.js';
import { OMNICHANNEL_OUTBOX_DISPATCH_ROUTE, OMNICHANNEL_WORKER_SERVICE_NAME } from '../../omnichannel/outbound-dispatch.service.js';
import type { FastifyRequest } from 'fastify';
import type { ConfigService } from '../../config/config.service.js';
import type {
  InternalServiceAuthConfig,
  InternalServiceClaims,
  InternalServiceIdentity,
  InternalServiceValidationResult,
} from './internal-service-auth.types.js';

const internalServiceTokenHeader = 'x-internal-service-token';
const internalServiceNameHeader = 'x-internal-service-name';

export class InternalServiceAuthProvider {
  constructor(private readonly config: InternalServiceAuthConfig) {}

  static fromConfig(config: ConfigService): InternalServiceAuthProvider {
    // F0-D8b: com o envio no processo dedicado, o worker tem token e nome próprios e só a rota de envio.
    const workerToken = config.get('OMNICHANNEL_OUTBOX_DISPATCH_MODE') === 'dedicated'
      ? config.get('OMNICHANNEL_WORKER_SERVICE_TOKEN')
      : undefined;
    return new InternalServiceAuthProvider({
      token: config.get('INTERNAL_SERVICE_TOKEN'),
      serviceName: config.get('INTERNAL_SERVICE_NAME'),
      allowedNames: config.get('INTERNAL_SERVICE_ALLOWED_NAMES'),
      ...(workerToken ? {
        namedTokens: { [OMNICHANNEL_WORKER_SERVICE_NAME]: workerToken },
        routeAllowlist: { [OMNICHANNEL_WORKER_SERVICE_NAME]: [`POST ${OMNICHANNEL_OUTBOX_DISPATCH_ROUTE}`] },
      } : {}),
    });
  }

  authenticate(request: FastifyRequest): InternalServiceValidationResult {
    const token = this.tokenFromRequest(request);
    if (!token) {
      return {
        valid: false,
        errorCode: 'INTERNAL_SERVICE_AUTH_REQUIRED',
      };
    }

    const presentedServiceName = this.serviceNameFromRequest(request);
    // F0-D8c: só chaves próprias do mapa (nada de __proto__/constructor da cadeia de protótipos).
    const ownNamedToken = presentedServiceName ? ownString(this.config.namedTokens, presentedServiceName) : undefined;
    const expectedToken = presentedServiceName ? ownNamedToken : this.config.token;
    if (!expectedToken) {
      return { valid: false, errorCode: 'INTERNAL_SERVICE_NOT_ALLOWED' };
    }
    const tokenResult = this.validateTokenAgainst(token, expectedToken);
    if (!tokenResult.valid) {
      return tokenResult;
    }

    const claims: InternalServiceClaims = {
      serviceName: presentedServiceName ?? this.config.serviceName,
    };
    // Um serviço com token próprio já foi validado pelo token dele; os demais pela lista de nomes.
    const ownToken = presentedServiceName !== undefined && ownNamedToken !== undefined;
    if (!ownToken) {
      const serviceResult = this.validateService(claims);
      if (!serviceResult.valid) {
        return serviceResult;
      }
    }

    const allowedRoutes = ownToken ? ownStringArray(this.config.routeAllowlist, claims.serviceName) : undefined;
    return {
      valid: true,
      identity: { ...this.buildServiceIdentity(claims), ...(allowedRoutes ? { allowedRoutes } : {}) },
    };
  }

  validateToken(token: string): InternalServiceValidationResult {
    return this.validateTokenAgainst(token, this.config.token);
  }

  private validateTokenAgainst(token: string, expectedToken: string): InternalServiceValidationResult {
    if (isUnsafeInternalServiceToken(expectedToken)) {
      return {
        valid: false,
        errorCode: 'INTERNAL_SERVICE_UNSAFE_CONFIGURATION',
      };
    }
    const expected = Buffer.from(expectedToken);
    const received = Buffer.from(token);

    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return {
        valid: false,
        errorCode: 'INTERNAL_SERVICE_INVALID_TOKEN',
      };
    }

    return { valid: true };
  }

  validateService(claims: InternalServiceClaims): InternalServiceValidationResult {
    if (!this.config.allowedNames.includes(claims.serviceName)) {
      return {
        valid: false,
        errorCode: 'INTERNAL_SERVICE_NOT_ALLOWED',
      };
    }

    return { valid: true };
  }

  buildServiceIdentity(claims: InternalServiceClaims): InternalServiceIdentity {
    return {
      serviceName: claims.serviceName,
      authenticatedAt: new Date().toISOString(),
    };
  }

  private tokenFromRequest(request: FastifyRequest): string | undefined {
    const value = request.headers[internalServiceTokenHeader];

    if (Array.isArray(value)) {
      return value[0];
    }

    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private serviceNameFromRequest(request: FastifyRequest): string | undefined {
    const value = request.headers[internalServiceNameHeader];
    const serviceName = Array.isArray(value) ? value[0] : value;
    return typeof serviceName === 'string' && serviceName.trim().length > 0
      ? serviceName.trim()
      : undefined;
  }
}

function ownString(record: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function ownStringArray(record: Readonly<Record<string, readonly string[]>> | undefined, key: string): string[] {
  if (!record || !Object.hasOwn(record, key)) return [];
  const value = record[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
