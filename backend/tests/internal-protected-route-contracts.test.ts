import { describe, expect, it, vi } from 'vitest';

import {
  applyRoutePolicy,
  createDefaultRoutePolicyRegistry,
} from '../api/src/security/index.js';
import {
  handleInternalAiMemoryIndex,
  handleInternalAiMemorySearch,
  handleInternalSofiaForget,
  handleInternalStorageUpload,
  internalAiMemoryIndexPolicy,
  internalAiMemoryIndexSchema,
  internalAiMemorySearchPolicy,
  internalAiMemorySearchSchema,
  internalSofiaForgetPolicyForScope,
  internalSofiaForgetSchema,
  internalStorageUploadPolicy,
  internalStorageUploadSchema,
} from '../api/src/routes/internal/index.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';
import type { ActorRole, Permission } from '../api/src/security/index.js';

function request(params: {
  body?: unknown;
  authenticated?: boolean;
  role?: ActorRole;
  tenantId?: string;
  companyId?: string;
  companyIds?: string[];
  permissions?: Permission[];
  headers?: Record<string, string>;
} = {}): FastifyRequest {
  const authenticated = params.authenticated ?? true;
  const role = params.role ?? 'manager';
  const tenantId = params.tenantId ?? 'tenant_1';
  const companyId = params.companyId ?? 'company-1';
  const companyIds = params.companyIds ?? [companyId];
  const actor = authenticated
    ? {
        id: 'actor-1',
        role,
        tenantId,
        companyId,
        companyIds,
        permissions: params.permissions,
      }
    : undefined;
  const authContext = authenticated
    ? {
        actorId: 'actor-1',
        tenantId,
        role,
        allowedRoles: [role],
        companyIds,
        issuedAt: 1,
        expiresAt: 2,
        isPlatformActor: false,
        isSystemActor: false,
      }
    : undefined;

  return {
    id: 'req-internal-1',
    body: params.body,
    authenticated,
    actor,
    authContext,
    ip: '127.0.0.1',
    method: 'POST',
    url: '/api/internal/test',
    routeOptions: { url: '/api/internal/test' },
    headers: {
      authorization: 'Bearer should-not-leak',
      cookie: 'session=should-not-leak',
      'user-agent': 'Internal Route Contract Test',
      ...params.headers,
    },
  } as unknown as FastifyRequest;
}

const uploadBody = {
  tenantId: 'tenant_1',
  companyId: 'company-1',
  module: 'contracts',
  filename: 'contract.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 3,
  objectBodyRef: 'object-body-ref-1',
};

const tenantContext = {
  identity: {
    tenantId: 'tenant_1',
    companyId: 'company-1',
    actorId: 'actor-1',
    actorRole: 'manager',
    requestId: 'req-internal-1',
  },
  scope: 'company',
  source: 'request_context',
  policy: {
    requireTenant: true,
    requireCompany: false,
    allowSystemOperation: false,
    allowInternalService: false,
    allowedCompanyIds: ['company-1'],
  },
  request: {
    requestId: 'req-internal-1',
    routeMethod: 'POST',
    routePath: '/api/internal/test',
  },
  systemOperation: false,
  createdAt: new Date(0).toISOString(),
} as const;

describe('Internal protected route contracts', () => {
  it('storage upload policy requires authentication and storage:upload permission', () => {
    expect(() => applyRoutePolicy(
      request({ body: uploadBody, authenticated: false }),
      internalStorageUploadPolicy,
    )).toThrow(/Authentication/u);

    expect(() => applyRoutePolicy(
      request({ body: uploadBody, role: 'viewer' }),
      internalStorageUploadPolicy,
    )).toThrow(/^Você não tem permissão para esta ação/u); // FIX-O13 (item 5): AUTH_PERMISSION_DENIED em português

    expect(() => applyRoutePolicy(
      request({ body: uploadBody, role: 'manager' }),
      internalStorageUploadPolicy,
    )).not.toThrow();
  });

  it('AI memory index and search policies require their permissions', () => {
    const body = { tenantId: 'tenant_1', companyId: 'company-1', module: 'support' };

    expect(internalAiMemoryIndexPolicy.permission?.permission).toBe('ai:memory:index');
    expect(internalAiMemorySearchPolicy.permission?.permission).toBe('ai:memory:read');
    expect(() => applyRoutePolicy(
      request({ body, role: 'viewer' }),
      internalAiMemoryIndexPolicy,
    )).toThrow(/^Você não tem permissão para esta ação/u); // FIX-O13 (item 5): AUTH_PERMISSION_DENIED em português
    expect(() => applyRoutePolicy(
      request({ body, role: 'manager' }),
      internalAiMemoryIndexPolicy,
    )).not.toThrow();
    expect(() => applyRoutePolicy(
      request({ body, role: 'manager' }),
      internalAiMemorySearchPolicy,
    )).not.toThrow();
  });

  it('Sofia forget policy selects permission by scope', () => {
    expect(internalSofiaForgetPolicyForScope('customer').permission?.permission).toBe('sofia:forget:customer');
    expect(internalSofiaForgetPolicyForScope('tenant').permission?.permission).toBe('sofia:forget:tenant');

    expect(() => applyRoutePolicy(
      request({
        role: 'manager',
        body: { tenantId: 'tenant_1', companyId: 'company-1', scope: 'customer' },
      }),
      internalSofiaForgetPolicyForScope('customer'),
    )).not.toThrow();
    expect(() => applyRoutePolicy(
      request({
        role: 'tenant_admin',
        body: { tenantId: 'tenant_1', scope: 'tenant', explicitAllowTenantWide: true },
      }),
      internalSofiaForgetPolicyForScope('tenant'),
    )).toThrow(/^Você não tem permissão para esta ação/u); // FIX-O13 (item 5): AUTH_PERMISSION_DENIED em português
  });

  it('schemas reject invalid payloads and raw JSON buffers', () => {
    expect(internalStorageUploadSchema.safeParse({
      ...uploadBody,
      buffer: 'raw-buffer-not-allowed',
    }).success).toBe(false);
    expect(internalStorageUploadSchema.safeParse({
      ...uploadBody,
      objectBodyRef: '',
    }).success).toBe(false);
    expect(internalAiMemoryIndexSchema.safeParse({
      tenantId: '',
      module: 'support',
      content: 'x',
    }).success).toBe(false);
    expect(internalAiMemorySearchSchema.safeParse({
      tenantId: 'tenant_1',
      module: 'support',
      query: '',
    }).success).toBe(false);
    expect(internalSofiaForgetSchema.safeParse({
      tenantId: 'tenant_1',
      scope: 'memory_document',
    }).success).toBe(false);
  });

  it('structural handlers use request-scoped factories and return success envelopes', async () => {
    const createStorage = vi.fn(() => ({
      auditContext: { requestId: 'req-internal-1' },
      tenantContext,
      execute: vi.fn(async () => ({
        success: true,
        objectKey: 'object-key',
        bucket: 'dz23-storage',
        sha256: 'hash',
        size: 3,
        mime: 'application/pdf',
        normalizedFilename: 'contract.pdf',
        auditPayload: {
          allowed: true,
          code: 'UPLOAD_ALLOWED',
          tenantId: 'tenant_1',
          companyId: 'company-1',
          module: 'contracts',
          originalFilename: 'contract.pdf',
          normalizedFilename: 'contract.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 3,
          metadataKeys: [],
        },
      })),
    }));
    const storageResponse = await handleInternalStorageUpload(request({
      body: uploadBody,
      role: 'manager',
    }), {
      createUseCaseForRequest: createStorage,
      loadUploadBuffer: vi.fn(async () => Buffer.from('pdf')),
      useCaseDependencies: { useCase: { execute: vi.fn() } },
    });

    expect(storageResponse).toMatchObject({
      success: true,
      requestId: 'req-internal-1',
      data: { success: true, bucket: 'dz23-storage' },
    });
    expect(createStorage).toHaveBeenCalledOnce();
  });

  it('AI and Sofia handlers use request-scoped factories', async () => {
    const createIndex = vi.fn(() => ({
      auditContext: { requestId: 'req-internal-1' },
      tenantContext,
      execute: vi.fn(async () => ({ memoryDocumentId: 'memory-1', collectionName: 'collection' })),
    }));
    const createSearch = vi.fn(() => ({
      auditContext: { requestId: 'req-internal-1' },
      tenantContext,
      execute: vi.fn(async () => []),
    }));
    const createForget = vi.fn(() => ({
      auditContext: { requestId: 'req-internal-1' },
      tenantContext,
      execute: vi.fn(async () => ({
        success: true,
        status: 'scheduled',
        scope: 'customer',
        tenantId: 'tenant_1',
        retentionDays: 180,
        physicalDeleteExecuted: false,
      })),
    }));

    await handleInternalAiMemoryIndex(request({
      role: 'manager',
      body: { tenantId: 'tenant_1', companyId: 'company-1', module: 'support', content: 'content' },
    }), {
      createUseCaseForRequest: createIndex,
      useCaseDependencies: { useCase: { execute: vi.fn() } },
    });
    await handleInternalAiMemorySearch(request({
      role: 'manager',
      body: { tenantId: 'tenant_1', companyId: 'company-1', module: 'support', query: 'query' },
    }), {
      createUseCaseForRequest: createSearch,
      useCaseDependencies: { useCase: { execute: vi.fn() } },
    });
    await handleInternalSofiaForget(request({
      role: 'manager',
      body: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        scope: 'customer',
        customerId: 'customer-1',
        idempotencyKey: 'key-1',
      },
    }), {
      createUseCaseForRequest: createForget,
      useCaseDependencies: { useCase: { execute: vi.fn() } },
    });

    expect(createIndex).toHaveBeenCalledOnce();
    expect(createSearch).toHaveBeenCalledOnce();
    expect(createForget).toHaveBeenCalledOnce();
  });

  it('unknown internal routes remain denied by default and health endpoints remain public', async () => {
    const registry = createDefaultRoutePolicyRegistry();
    expect(registry.match('POST', '/api/internal/storage/upload')).toMatchObject({ matched: false });
    expect(registry.match('POST', '/api/internal/ai-memory/index')).toMatchObject({ matched: false });
    expect(registry.match('POST', '/api/internal/sofia/forget')).toMatchObject({ matched: false });

    const context = await buildTestApp();
    for (const url of ['/api/health', '/api/live', '/api/ready', '/api/version']) {
      const response = await context.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }
    await context.close();
  }, 60_000);

  it('errors do not leak token, headers or secrets', () => {
    try {
      applyRoutePolicy(
        request({
          authenticated: false,
          body: uploadBody,
          headers: { authorization: 'Bearer secret-token-value' },
        }),
        internalStorageUploadPolicy,
      );
      throw new Error('Expected route policy to reject anonymous request.');
    } catch (error) {
      const serialized = JSON.stringify(error);
      expect(serialized).not.toContain('secret-token-value');
      expect(serialized).not.toContain('should-not-leak');
      expect(serialized).not.toContain('authorization');
      expect(serialized).not.toContain('cookie');
    }
  });
});
