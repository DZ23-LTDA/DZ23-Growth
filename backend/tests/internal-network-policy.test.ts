import { describe, expect, it } from 'vitest';

import { InternalNetworkPolicy } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';
import type { InternalNetworkPolicyConfig } from '../api/src/security/index.js';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

function policy(overrides: Partial<InternalNetworkPolicyConfig> = {}): InternalNetworkPolicy {
  return new InternalNetworkPolicy({
    environment: 'test',
    allowedIps: ['127.0.0.1', '::1'],
    allowedCidrs: [],
    explicitAllowlistConfigured: false,
    trustProxyHeaders: false,
    trustedProxyCidrs: [],
    ...overrides,
  });
}

function request(params: {
  remoteAddress?: string;
  ip?: string;
  forwardedFor?: string;
} = {}): FastifyRequest {
  return {
    ip: params.ip ?? params.remoteAddress ?? '127.0.0.1',
    headers: {
      ...(params.forwardedFor ? { 'x-forwarded-for': params.forwardedFor } : {}),
    },
    raw: {
      socket: {
        remoteAddress: params.remoteAddress ?? '127.0.0.1',
      },
    },
  } as unknown as FastifyRequest;
}

describe('Internal Network Policy', () => {
  it('allows localhost in test/dev by default', () => {
    const result = policy().validateRequest(request({ remoteAddress: '127.0.0.1' }));

    expect(result).toMatchObject({
      valid: true,
      source: {
        ip: '127.0.0.1',
        forwardedForUsed: false,
      },
    });
  });

  it('denies non-allowlisted IPs', () => {
    const result = policy({
      allowedIps: ['10.0.0.10'],
      allowedCidrs: [],
      explicitAllowlistConfigured: true,
    }).validateRequest(request({ remoteAddress: '192.168.1.10' }));

    expect(result).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_NETWORK_FORBIDDEN',
    });
  });

  it('allows CIDR ranges', () => {
    const result = policy({
      allowedIps: [],
      allowedCidrs: ['10.20.0.0/16'],
      explicitAllowlistConfigured: true,
    }).validateRequest(request({ remoteAddress: '10.20.30.40' }));

    expect(result.valid).toBe(true);
  });

  it('uses x-forwarded-for only when proxy is trusted', () => {
    const result = policy({
      allowedIps: ['203.0.113.10'],
      allowedCidrs: [],
      explicitAllowlistConfigured: true,
      trustProxyHeaders: true,
      trustedProxyCidrs: ['10.0.0.0/24'],
    }).validateRequest(request({
      remoteAddress: '10.0.0.5',
      forwardedFor: '203.0.113.10, 198.51.100.10',
    }));

    expect(result).toMatchObject({
      valid: true,
      source: {
        ip: '203.0.113.10',
        remoteIp: '10.0.0.5',
        trustedProxy: true,
        forwardedForUsed: true,
      },
    });
  });

  it('ignores x-forwarded-for when proxy is not trusted', () => {
    const result = policy({
      allowedIps: ['203.0.113.10'],
      allowedCidrs: [],
      explicitAllowlistConfigured: true,
      trustProxyHeaders: true,
      trustedProxyCidrs: ['10.0.0.0/24'],
    }).validateRequest(request({
      remoteAddress: '198.51.100.20',
      forwardedFor: '203.0.113.10',
    }));

    expect(result).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_NETWORK_FORBIDDEN',
    });
  });

  it('blocks production without explicit allowlist', () => {
    const result = policy({
      environment: 'production',
      allowedIps: [],
      allowedCidrs: [],
      explicitAllowlistConfigured: false,
    }).validateRequest(request({ remoteAddress: '127.0.0.1' }));

    expect(result).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_NETWORK_FORBIDDEN',
    });
  });

  it('rejects invalid source IPs', () => {
    const result = policy().validateRequest(request({ remoteAddress: 'invalid ip' }));

    expect(result).toMatchObject({
      valid: false,
      errorCode: 'INTERNAL_NETWORK_INVALID_IP',
    });
  });

  it('internal route requires network policy before service token', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_IPS: '10.0.0.10',
      INTERNAL_ROUTES_ALLOWED_CIDRS: '',
    });
    context.app.internalNetworkPolicy = policy({
      allowedIps: ['10.0.0.10'],
      allowedCidrs: [],
      explicitAllowlistConfigured: true,
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        module: 'contracts',
        filename: 'contract.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 3,
        objectBodyRef: 'object-body-ref',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      success: false,
      code: 'INTERNAL_NETWORK_FORBIDDEN',
    });
    await context.close();
  });

  it('errors do not leak forwarded headers or service token', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    context.app.internalNetworkPolicy = policy({
      allowedIps: ['10.0.0.10'],
      allowedCidrs: [],
      explicitAllowlistConfigured: true,
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/storage/upload',
      headers: {
        'x-forwarded-for': '203.0.113.10',
        'x-internal-service-token': internalServiceToken,
      },
      payload: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        module: 'contracts',
        filename: 'contract.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 3,
        objectBodyRef: 'object-body-ref',
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(403);
    expect(serialized).not.toContain('203.0.113.10');
    expect(serialized).not.toContain(internalServiceToken);
    expect(serialized).not.toContain('x-forwarded-for');
    await context.close();
  });
});
