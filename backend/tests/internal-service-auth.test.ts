import { describe, expect, it } from 'vitest';

import {
  InternalServiceAuthProvider,
  requireInternalService,
} from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

function request(headers: Record<string, string> = {}): FastifyRequest {
  return {
    headers,
  } as unknown as FastifyRequest;
}

describe('Internal Service Auth', () => {
  it('accepts a valid X-Internal-Service-Token', () => {
    const provider = new InternalServiceAuthProvider({
      token: internalServiceToken,
      serviceName: 'dz23-internal',
      allowedNames: ['dz23-internal'],
    });
    const result = provider.authenticate(request({
      'x-internal-service-token': internalServiceToken,
    }));

    expect(result).toMatchObject({
      valid: true,
      identity: {
        serviceName: 'dz23-internal',
      },
    });
    expect(result.identity?.authenticatedAt).toBeTruthy();
  });

  it('rejects invalid tokens without leaking token value', () => {
    const provider = new InternalServiceAuthProvider({
      token: internalServiceToken,
      serviceName: 'dz23-internal',
      allowedNames: ['dz23-internal'],
    });
    const result = provider.authenticate(request({
      'x-internal-service-token': 'invalid-internal-service-token-value',
    }));
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_SERVICE_INVALID_TOKEN',
    });
    expect(serialized).not.toContain('invalid-internal-service-token-value');
    expect(serialized).not.toContain(internalServiceToken);
  });

  it('fails closed when the configured token is a known placeholder', () => {
    const unsafeToken = 'placeholder-internal-service-token-at-least-32-chars';
    const provider = new InternalServiceAuthProvider({
      token: unsafeToken,
      serviceName: 'dz23-internal',
      allowedNames: ['dz23-internal'],
    });

    expect(provider.authenticate(request({
      'x-internal-service-token': unsafeToken,
    }))).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_SERVICE_UNSAFE_CONFIGURATION',
    });
  });

  it('rejects service names outside the allowlist', () => {
    const provider = new InternalServiceAuthProvider({
      token: internalServiceToken,
      serviceName: 'unknown-service',
      allowedNames: ['dz23-internal'],
    });

    expect(provider.authenticate(request({
      'x-internal-service-token': internalServiceToken,
    }))).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_SERVICE_NOT_ALLOWED',
    });
  });

  it('authenticates the caller name from the request header and rejects a forged name', () => {
    const provider = new InternalServiceAuthProvider({
      token: internalServiceToken,
      serviceName: 'dz23-internal',
      allowedNames: ['dz23-internal', 'dz23-worker'],
      namedTokens: { 'dz23-worker': 'worker-service-token-6af4d2b8c3e1097f5a2d4e6b' },
    });

    expect(provider.authenticate(request({
      'x-internal-service-token': 'worker-service-token-6af4d2b8c3e1097f5a2d4e6b',
      'x-internal-service-name': 'dz23-worker',
    }))).toMatchObject({
      valid: true,
      identity: { serviceName: 'dz23-worker' },
    });
    expect(provider.authenticate(request({
      'x-internal-service-token': internalServiceToken,
      'x-internal-service-name': 'dz23-worker',
    }))).toMatchObject({ valid: false, errorCode: 'INTERNAL_SERVICE_INVALID_TOKEN' });
    expect(provider.authenticate(request({
      'x-internal-service-token': internalServiceToken,
      'x-internal-service-name': 'dz23-unknown-service',
    }))).toMatchObject({ valid: false, errorCode: 'INTERNAL_SERVICE_NOT_ALLOWED' });
  });

  it('requireInternalService rejects requests without internal identity', () => {
    expect(() => requireInternalService({
      isInternalService: false,
      internalService: undefined,
    } as unknown as FastifyRequest)).toThrow(/Internal service authentication/u);
  });

  it('service token does not authenticate a user', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'false',
    });
    context.app.get('/__test/internal-service-state', async (fastifyRequest) => ({
      authenticated: fastifyRequest.authenticated,
      isInternalService: fastifyRequest.isInternalService,
      internalService: fastifyRequest.internalService,
      actor: fastifyRequest.actor,
    }));
    await context.app.ready();

    const response = await context.app.inject({
      method: 'GET',
      url: '/__test/internal-service-state',
      headers: { 'x-internal-service-token': internalServiceToken },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      authenticated: false,
      isInternalService: true,
      internalService: { serviceName: 'dz23-internal' },
    });
    expect(response.json().actor).toBeUndefined();
    await context.close();
  });
});
