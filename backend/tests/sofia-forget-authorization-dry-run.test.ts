import { describe, expect, it } from 'vitest';

import {
  DryRunSofiaForgetUseCase,
  InMemorySofiaForgetAuditRepository,
  InMemorySofiaForgetIdempotencyRepository,
  RequestSofiaForgetUseCase,
  buildSofiaForgetIdempotencyScopedKey,
} from '../api/src/ai/sofia/index.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';

import type { SofiaForgetRequest } from '../api/src/ai/sofia/index.js';

describe('Sofia Forget Authorization, Dry Run and Idempotency', () => {
  it('denies forget without authorization', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);
    const request = authorizedForgetRequest({
      authorization: undefined,
    });

    const result = await useCase.execute(request);

    expect(result).toMatchObject({
      success: false,
      status: 'denied',
      code: 'SOFIA_FORGET_AUTHORIZATION_REQUIRED',
      physicalDeleteExecuted: false,
    });
  });

  it('denies tenant-wide forget without explicit tenant permission and flag', async () => {
    const useCase = new RequestSofiaForgetUseCase(new InMemorySofiaForgetAuditRepository());
    const request = authorizedForgetRequest({
      scope: 'tenant',
      explicitAllowTenantWide: false,
      authorization: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        permissions: ['sofia:forget:memory_document'],
      },
    });

    const result = await useCase.execute(request);

    expect(result).toMatchObject({
      success: false,
      code: 'SOFIA_FORGET_TENANT_WIDE_DENIED',
    });
  });

  it('keeps physical delete denied even when permission exists', async () => {
    const useCase = new RequestSofiaForgetUseCase(new InMemorySofiaForgetAuditRepository());
    const request = authorizedForgetRequest({
      physicalDeleteRequested: true,
      authorization: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        permissions: ['sofia:forget:memory_document', 'sofia:forget:physical_delete'],
      },
    });

    const result = await useCase.execute(request);

    expect(result).toMatchObject({
      success: false,
      code: 'SOFIA_FORGET_PHYSICAL_DELETE_UNSUPPORTED',
      physicalDeleteExecuted: false,
    });
  });

  it('requires dry-run before scheduling', async () => {
    const useCase = new RequestSofiaForgetUseCase(new InMemorySofiaForgetAuditRepository());
    const request = {
      ...authorizedForgetRequest(),
      dryRun: undefined,
    };

    const result = await useCase.execute(request);

    expect(result).toMatchObject({
      success: false,
      code: 'SOFIA_FORGET_DRY_RUN_REQUIRED',
    });
  });

  it('requires idempotency key for every forget request', async () => {
    const useCase = new RequestSofiaForgetUseCase(new InMemorySofiaForgetAuditRepository());
    const request = {
      ...authorizedForgetRequest(),
      idempotencyKey: undefined,
    };

    const result = await useCase.execute(request);

    expect(result).toMatchObject({
      success: false,
      code: 'SOFIA_FORGET_IDEMPOTENCY_KEY_REQUIRED',
    });
  });

  it('returns a consistent result for the same idempotency key and scoped target', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const idempotency = new InMemorySofiaForgetIdempotencyRepository();
    const useCase = new RequestSofiaForgetUseCase(audit, undefined, idempotency);
    const request = authorizedForgetRequest({
      idempotencyKey: 'same-key',
    });

    const first = await useCase.execute(request);
    const second = await useCase.execute(request);

    expect(second).toEqual(first);
    expect(await audit.listByTenant('tenant_1')).toHaveLength(4);
  });

  it('scopes idempotency key by tenant, user, scope and target', async () => {
    const idempotency = new InMemorySofiaForgetIdempotencyRepository();
    const useCase = new RequestSofiaForgetUseCase(
      new InMemorySofiaForgetAuditRepository(),
      undefined,
      idempotency,
    );
    const first = authorizedForgetRequest({
      idempotencyKey: 'shared-key',
      documentId: 'memory-1',
    });
    const second = authorizedForgetRequest({
      idempotencyKey: 'shared-key',
      documentId: 'memory-2',
    });

    const firstResult = await useCase.execute(first);
    const secondResult = await useCase.execute(second);

    expect(firstResult.documentId).toBe('memory-1');
    expect(secondResult.documentId).toBe('memory-2');
    expect(buildSofiaForgetIdempotencyScopedKey(first)).not.toBe(buildSofiaForgetIdempotencyScopedKey(second));
  });

  it('schedules only after authorization and dry-run', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);
    const request = authorizedForgetRequest();

    const result = await useCase.execute(request);

    expect(result).toMatchObject({
      success: true,
      status: 'scheduled',
      physicalDeleteExecuted: false,
      dryRun: {
        valid: true,
        physicalDeleteAllowed: false,
      },
    });
    expect((await audit.listByTenant('tenant_1')).map((event) => event.action)).toEqual([
      'forget_requested',
      'forget_validated',
      'forget_scheduled',
    ]);
  });

  it('does not store secrets in audit records', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);
    const request = authorizedForgetRequest({
      metadataKeys: ['token', 'source'],
      reason: 'token=secret-value email pessoa@example.com',
    });

    await useCase.execute(request);
    const serialized = JSON.stringify(await audit.listByTenant('tenant_1'));

    expect(serialized).toContain('[redacted-metadata-key]');
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('pessoa@example.com');
    expect(serialized).not.toContain('buffer');
  });

  it('keeps physical_delete_executed false in dry-run preview and result', async () => {
    const dryRun = new DryRunSofiaForgetUseCase().execute({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
    } satisfies SofiaForgetRequest);
    const useCase = new RequestSofiaForgetUseCase(new InMemorySofiaForgetAuditRepository());
    const result = await useCase.execute(authorizedForgetRequest({ dryRun }));

    expect(dryRun.physicalDeleteAllowed).toBe(false);
    expect(dryRun.auditPreview.physicalDeleteExecuted).toBe(false);
    expect(result.physicalDeleteExecuted).toBe(false);
  });
});
