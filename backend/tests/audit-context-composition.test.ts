import { describe, expect, it, vi } from 'vitest';

import {
  createAuditContextFromRequest,
  createIndexMemoryUseCaseForRequest,
  createInternalUploadUseCaseForRequest,
  createSearchMemoryUseCaseForRequest,
  createSofiaForgetUseCaseForRequest,
  createTenantContextFromRequest,
} from '../api/src/composition/index.js';

import type { FastifyRequest } from 'fastify';
import type { InternalUploadInput, InternalUploadResult } from '../api/src/storage/index.js';
import type {
  AiMemorySearchResult,
  IndexMemoryDocumentInput,
  IndexMemoryDocumentResult,
  SearchMemoryInput,
} from '../api/src/ai/memory/index.js';
import type { SofiaForgetRequest, SofiaForgetResult } from '../api/src/ai/sofia/index.js';
import type { ActorRole, AuditRequestContext } from '../api/src/security/index.js';

function request(overrides: {
  authenticated?: boolean;
  actorRole?: ActorRole;
  actorCompanyId?: string;
  actorTenantId?: string;
  allowedCompanyIds?: string[];
  headers?: Record<string, string>;
  internalService?: boolean;
} = {}): FastifyRequest {
  const authenticated = overrides.authenticated ?? false;
  const actorRole = overrides.actorRole ?? 'manager';
  const allowedCompanyIds = overrides.allowedCompanyIds ?? ['company-1'];
  const actor = authenticated
    ? {
        id: 'actor-1',
        role: actorRole,
        tenantId: overrides.actorTenantId ?? 'tenant_1',
        companyId: overrides.actorCompanyId ?? 'company-1',
        companyIds: allowedCompanyIds,
      }
    : undefined;
  const authContext = authenticated
    ? {
        actorId: 'actor-1',
        tenantId: overrides.actorTenantId ?? 'tenant_1',
        role: actorRole,
        allowedRoles: [actorRole],
        companyIds: allowedCompanyIds,
        issuedAt: 1,
        expiresAt: 2,
        isPlatformActor: false,
        isSystemActor: false,
      }
    : undefined;

  return {
    id: 'req-composition-1',
    authenticated,
    actor,
    authContext,
    isInternalService: overrides.internalService ?? false,
    internalService: overrides.internalService
      ? { serviceName: 'dz23-internal', authenticatedAt: new Date(0).toISOString() }
      : undefined,
    ip: '::ffff:127.0.0.1',
    method: 'POST',
    url: '/internal/composition-test?x=1',
    routeOptions: { url: '/internal/composition-test' },
    headers: {
      'user-agent': 'Composition Test Agent',
      authorization: 'Bearer should-not-leak',
      cookie: 'session=should-not-leak',
      ...overrides.headers,
    },
  } as unknown as FastifyRequest;
}

describe('Audit context composition', () => {
  it('creates auditContext from anonymous request', () => {
    const auditContext = createAuditContextFromRequest(request());

    expect(auditContext).toMatchObject({
      requestId: 'req-composition-1',
      authenticated: false,
      ip: '127.0.0.1',
      userAgent: 'Composition Test Agent',
      routeMethod: 'POST',
      routePath: '/internal/composition-test',
    });
    expect(auditContext.actorId).toBeUndefined();
    expect(JSON.stringify(auditContext)).not.toContain('should-not-leak');
    expect(JSON.stringify(auditContext)).not.toContain('authorization');
    expect(JSON.stringify(auditContext)).not.toContain('cookie');
  });

  it('creates auditContext from authenticated request', () => {
    const auditContext = createAuditContextFromRequest(request({ authenticated: true, actorRole: 'tenant_owner' }));

    expect(auditContext).toMatchObject({
      requestId: 'req-composition-1',
      authenticated: true,
      actorId: 'actor-1',
      actorRole: 'tenant_owner',
      tenantId: 'tenant_1',
      companyId: 'company-1',
    });
  });

  it('injects auditContext into storage use case execution', async () => {
    let received: InternalUploadInput | undefined;
    const useCase = {
      execute: vi.fn(async (input: InternalUploadInput): Promise<InternalUploadResult> => {
        received = input;
        return {
          success: true,
          objectKey: 'object-key',
          bucket: 'dz23-storage',
          sha256: 'hash',
          size: input.sizeBytes,
          mime: input.mimeType,
          normalizedFilename: input.filename,
          auditPayload: {
            allowed: true,
            code: 'UPLOAD_ALLOWED',
            module: input.module,
            originalFilename: input.filename,
            normalizedFilename: input.filename,
            mimeType: input.mimeType,
            sizeBytes: input.sizeBytes,
            metadataKeys: [],
            tenantId: input.tenantId,
            companyId: input.companyId,
          },
        };
      }),
    };
    const scoped = createInternalUploadUseCaseForRequest(request({ authenticated: true }), { useCase });

    await scoped.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 3,
      buffer: Buffer.from('pdf'),
    });

    expect(received?.auditContext).toMatchObject({
      requestId: 'req-composition-1',
      actorId: 'actor-1',
      actorRole: 'manager',
    });
    expect(received?.tenantContext).toMatchObject({
      identity: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
      },
      source: 'request_context',
    });
    expect(useCase.execute).toHaveBeenCalledOnce();
  });

  it('injects auditContext into AI memory index and search executions', async () => {
    const indexInputs: IndexMemoryDocumentInput[] = [];
    const searchInputs: SearchMemoryInput[] = [];
    const indexUseCase = {
      execute: vi.fn(async (input: IndexMemoryDocumentInput): Promise<IndexMemoryDocumentResult> => {
        indexInputs.push(input);
        return { memoryDocumentId: 'memory-1', collectionName: 'dz23_tenant_1_support' };
      }),
    };
    const searchUseCase = {
      execute: vi.fn(async (input: SearchMemoryInput): Promise<AiMemorySearchResult[]> => {
        searchInputs.push(input);
        return [];
      }),
    };
    const fastifyRequest = request({ authenticated: true, actorRole: 'tenant_admin' });

    await createIndexMemoryUseCaseForRequest(fastifyRequest, { useCase: indexUseCase }).execute({
      tenantId: 'tenant_1',
      module: 'support',
      content: 'content',
    });
    await createSearchMemoryUseCaseForRequest(fastifyRequest, { useCase: searchUseCase }).execute({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'query',
    });

    expect(indexInputs[0]?.auditContext).toMatchObject({
      requestId: 'req-composition-1',
      actorId: 'actor-1',
      actorRole: 'tenant_admin',
    });
    expect(indexInputs[0]?.tenantContext?.identity.tenantId).toBe('tenant_1');
    expect(searchInputs[0]?.auditContext).toMatchObject({
      requestId: 'req-composition-1',
      actorId: 'actor-1',
      actorRole: 'tenant_admin',
    });
    expect(searchInputs[0]?.tenantContext?.identity.tenantId).toBe('tenant_1');
  });

  it('injects auditContext into Sofia forget execution', async () => {
    const inputs: SofiaForgetRequest[] = [];
    const useCase = {
      execute: vi.fn(async (input: SofiaForgetRequest): Promise<SofiaForgetResult> => {
        inputs.push(input);
        return {
          success: true,
          status: 'scheduled',
          scope: input.scope,
          tenantId: input.tenantId,
          retentionDays: 90,
          physicalDeleteExecuted: false,
        };
      }),
    };

    await createSofiaForgetUseCaseForRequest(request({ authenticated: true, actorRole: 'tenant_owner' }), { useCase })
      .execute({
        tenantId: 'tenant_1',
        scope: 'memory_document',
        documentId: 'memory-1',
      });

    expect(inputs[0]?.auditContext).toMatchObject({
      requestId: 'req-composition-1',
      actorId: 'actor-1',
      actorRole: 'tenant_owner',
    });
    expect(inputs[0]?.tenantContext?.identity.tenantId).toBe('tenant_1');
  });

  it('creates TenantContext from authenticated actor request', () => {
    const tenantContext = createTenantContextFromRequest(request({ authenticated: true, actorRole: 'tenant_admin' }));

    expect(tenantContext).toMatchObject({
      identity: {
        tenantId: 'tenant_1',
        companyId: 'company-1',
        actorId: 'actor-1',
        actorRole: 'tenant_admin',
      },
      source: 'request_context',
      scope: 'company',
    });
  });

  it('blocks missing tenant before request-scoped composition', () => {
    expect(() => createTenantContextFromRequest(request())).toThrow(/tenant/u);
  });

  it('blocks internal service without trusted tenant context', () => {
    expect(() => createTenantContextFromRequest(request({ internalService: true }))).toThrow(/tenant/u);
  });

  it('blocks company outside resolved tenant context', async () => {
    const useCase = {
      execute: vi.fn(async (input: InternalUploadInput): Promise<InternalUploadResult> => ({
        success: true,
        objectKey: 'object-key',
        bucket: 'dz23-storage',
        sha256: 'hash',
        size: input.sizeBytes,
        mime: input.mimeType,
        normalizedFilename: input.filename,
        auditPayload: {
          allowed: true,
          code: 'UPLOAD_ALLOWED',
          module: input.module,
          originalFilename: input.filename,
          normalizedFilename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          metadataKeys: [],
          tenantId: input.tenantId,
          companyId: input.companyId,
        },
      })),
    };
    const scoped = createInternalUploadUseCaseForRequest(request({ authenticated: true }), { useCase });

    expect(() => scoped.execute({
      tenantId: 'tenant_1',
      companyId: 'company-2',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 3,
      buffer: Buffer.from('pdf'),
    })).toThrow(/companyId/u);
    expect(useCase.execute).not.toHaveBeenCalled();
  });

  it('blocks platform owner cross-tenant input automatically', async () => {
    const useCase = {
      execute: vi.fn(async (input: SearchMemoryInput): Promise<AiMemorySearchResult[]> => {
        expect(input.tenantId).toBe('tenant_2');
        return [];
      }),
    };
    const scoped = createSearchMemoryUseCaseForRequest(
      request({ authenticated: true, actorRole: 'platform_owner', actorTenantId: 'tenant_1' }),
      { useCase },
    );

    expect(() => scoped.execute({
      tenantId: 'tenant_2',
      module: 'support',
      query: 'query',
    })).toThrow(/tenantId/u);
    expect(useCase.execute).not.toHaveBeenCalled();
  });

  it('keeps audit context redacted while carrying safe TenantContext reference', () => {
    const tenantContext = createTenantContextFromRequest(request({
      authenticated: true,
      headers: {
        authorization: 'Bearer should-not-leak',
        'x-api-key': 'should-not-leak',
      },
    }));
    const auditContext = createAuditContextFromRequest(request({ authenticated: true }), tenantContext);
    const serialized = JSON.stringify(auditContext);

    expect(auditContext.tenantContext).toEqual({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      scope: 'company',
      source: 'request_context',
    });
    expect(serialized).not.toContain('should-not-leak');
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain('cookie');
  });

  it('rejects company outside actor context before factory execution', () => {
    expect(() => createAuditContextFromRequest(request({
      authenticated: true,
      actorCompanyId: 'company-2',
      allowedCompanyIds: ['company-1'],
    }))).toThrow(/companyId/u);
  });

  it('keeps factories mockable and exposes the computed auditContext', () => {
    const useCase = {
      execute: vi.fn(async (_input: SofiaForgetRequest): Promise<SofiaForgetResult> => ({
        success: false,
        status: 'denied',
        scope: 'tenant',
        tenantId: 'tenant_1',
        retentionDays: 90,
        physicalDeleteExecuted: false,
      })),
    };
    const scoped = createSofiaForgetUseCaseForRequest(request({ authenticated: true }), { useCase });
    const auditContext: AuditRequestContext = scoped.auditContext;

    expect(auditContext.requestId).toBe('req-composition-1');
    expect(useCase.execute).not.toHaveBeenCalled();
  });
});
