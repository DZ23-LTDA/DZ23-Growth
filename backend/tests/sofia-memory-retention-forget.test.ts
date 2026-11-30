import { describe, expect, it } from 'vitest';

import {
  InMemorySofiaForgetAuditRepository,
  RequestSofiaForgetUseCase,
  retentionDaysForSensitivity,
  validateSofiaForgetRequest,
} from '../api/src/ai/sofia/index.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';

describe('Sofia Memory Retention and Forget Policy', () => {
  it('schedules a valid memory_document forget without physical delete', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);
    const result = await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
      sensitivity: 'internal',
    }));

    expect(result).toMatchObject({
      success: true,
      status: 'scheduled',
      scope: 'memory_document',
      tenantId: 'tenant_1',
      documentId: 'memory-1',
      retentionDays: 365,
      physicalDeleteExecuted: false,
    });
  });

  it('denies tenant forget without explicit tenant-wide authorization', async () => {
    expect(validateSofiaForgetRequest({
      tenantId: 'tenant_1',
      scope: 'tenant',
    })).toMatchObject({
      allowed: false,
      code: 'SOFIA_FORGET_TENANT_WIDE_DENIED',
    });
  });

  it('denies company forget without companyId', async () => {
    expect(validateSofiaForgetRequest({
      tenantId: 'tenant_1',
      scope: 'company',
    })).toMatchObject({
      allowed: false,
      code: 'SOFIA_FORGET_COMPANY_REQUIRED',
    });
  });

  it('denies customer forget without customer identifier', async () => {
    expect(validateSofiaForgetRequest({
      tenantId: 'tenant_1',
      scope: 'customer',
      companyId: 'company-1',
    })).toMatchObject({
      allowed: false,
      code: 'SOFIA_FORGET_CUSTOMER_IDENTIFIER_REQUIRED',
    });
  });

  it('allows customer forget with a safe metadata key', () => {
    expect(validateSofiaForgetRequest({
      tenantId: 'tenant_1',
      scope: 'customer',
      companyId: 'company-1',
      metadataKeys: ['customerId'],
    })).toMatchObject({
      allowed: true,
      retentionDays: 365,
    });
  });

  it('denies physical delete requests', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);
    const result = await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
      physicalDeleteRequested: true,
    }));

    expect(result).toMatchObject({
      success: false,
      status: 'denied',
      code: 'SOFIA_FORGET_PHYSICAL_DELETE_UNSUPPORTED',
      physicalDeleteExecuted: false,
    });
  });

  it('uses retention defaults by sensitivity', () => {
    expect(retentionDaysForSensitivity('public')).toBe(365);
    expect(retentionDaysForSensitivity('internal')).toBe(365);
    expect(retentionDaysForSensitivity('confidential')).toBe(180);
    expect(retentionDaysForSensitivity('restricted')).toBe(90);
  });

  it('generates audit events for successful forget request', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);

    await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
    }));

    const events = await audit.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'forget_requested',
      'forget_validated',
      'forget_scheduled',
    ]);
  });

  it('generates audit events for denied forget request', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);

    await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'tenant',
      explicitAllowTenantWide: false,
      authorization: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        permissions: ['sofia:forget:tenant'],
      },
    }));

    const events = await audit.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'forget_requested',
      'forget_denied',
    ]);
    expect(events[1]).toMatchObject({
      status: 'denied',
      payload: { code: 'SOFIA_FORGET_TENANT_WIDE_DENIED' },
    });
  });

  it('does not store raw content, secrets or sensitive metadata values in audit', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);

    await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'tenant',
      metadataKeys: ['token', 'source'],
      reason: 'forget email pessoa@example.com token=hidden-value',
      explicitAllowTenantWide: false,
      authorization: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        permissions: ['sofia:forget:tenant'],
      },
    }));

    const serialized = JSON.stringify(await audit.listByTenant('tenant_1'));

    expect(serialized).toContain('[redacted-metadata-key]');
    expect(serialized).toContain('source');
    expect(serialized).not.toContain('pessoa@example.com');
    expect(serialized).not.toContain('hidden-value');
    expect(serialized).not.toContain('embedding');
    expect(serialized).not.toContain('rawContent');
  });
});
