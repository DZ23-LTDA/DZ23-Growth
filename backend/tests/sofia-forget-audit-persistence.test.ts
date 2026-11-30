import { describe, expect, it } from 'vitest';

import {
  DrizzleSofiaForgetAuditRepository,
  RequestSofiaForgetUseCase,
  SofiaForgetAuditUnavailableError,
} from '../api/src/ai/sofia/index.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type {
  SofiaForgetAuditEvent,
  SofiaForgetAuditPersistenceClient,
  SofiaForgetAuditPersistenceRow,
  SofiaForgetAuditTargetType,
  SofiaForgetStatus,
} from '../api/src/ai/sofia/index.js';

class FakeSofiaForgetAuditPersistenceClient implements SofiaForgetAuditPersistenceClient {
  readonly rows: SofiaForgetAuditPersistenceRow[] = [];

  constructor(private readonly fail = false) {}

  async insert(row: SofiaForgetAuditPersistenceRow): Promise<void> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    this.rows.push(row);
  }

  async findByTenant(tenantId: string): Promise<SofiaForgetAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId);
  }

  async findByTarget(
    tenantId: string,
    targetType: SofiaForgetAuditTargetType,
    targetId: string,
  ): Promise<SofiaForgetAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId && row.targetType === targetType && row.targetId === targetId);
  }

  async findByStatus(tenantId: string, status: SofiaForgetStatus): Promise<SofiaForgetAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId && row.status === status);
  }
}

function createEvent(overrides: Partial<SofiaForgetAuditEvent> = {}): SofiaForgetAuditEvent {
  return {
    id: '123e4567-e89b-12d3-a456-426614174100',
    action: 'forget_scheduled',
    status: 'scheduled',
    occurredAt: '2026-07-01T21:00:00.000Z',
    payload: {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      scope: 'memory_document',
      retentionDays: 365,
      physicalDeleteExecuted: false,
      physicalDeleteRequested: false,
      documentId: 'memory-1',
      module: 'support',
      sensitivity: 'internal',
      metadataKeys: ['source'],
      requestId: 'request-1',
      requestedBy: 'user-1',
    },
    ...overrides,
  };
}

describe('DrizzleSofiaForgetAuditRepository', () => {
  it('records forget audit events as persistence rows', async () => {
    const client = new FakeSofiaForgetAuditPersistenceClient();
    const repository = new DrizzleSofiaForgetAuditRepository(client);

    await repository.record(createEvent());

    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      userId: 'user-1',
      requestId: 'request-1',
      scope: 'memory_document',
      status: 'scheduled',
      targetType: 'memory_document',
      targetId: 'memory-1',
      module: 'support',
      sensitivity: 'internal',
      physicalDeleteExecuted: false,
      metadataKeys: ['source'],
    });
  });

  it('lists events by tenant, target and status', async () => {
    const client = new FakeSofiaForgetAuditPersistenceClient();
    const repository = new DrizzleSofiaForgetAuditRepository(client);

    await repository.record(createEvent());
    await repository.record(createEvent({
      id: '223e4567-e89b-12d3-a456-426614174100',
      status: 'denied',
      action: 'forget_denied',
      payload: {
        ...createEvent().payload,
        tenantId: 'tenant_2',
        documentId: 'memory-2',
        code: 'SOFIA_FORGET_DENIED',
      },
    }));

    await expect(repository.listByTenant('tenant_1')).resolves.toHaveLength(1);
    const tenantOne = createTenantContext({ identity: { tenantId: 'tenant_1', companyId: 'company-1' }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: ['company-1'] } });
    const tenantTwo = createTenantContext({ identity: { tenantId: 'tenant_2', companyId: 'company-1' }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: ['company-1'] } });
    await expect(repository.listByTarget(tenantTwo, 'memory_document', 'memory-2')).resolves.toHaveLength(1);
    await expect(repository.listByTarget(tenantOne, 'memory_document', 'memory-2')).resolves.toHaveLength(0);
    await expect(repository.listByStatus(tenantTwo, 'denied')).resolves.toHaveLength(1);
  });

  it('persists redacted data without raw content, query, embeddings or secrets', async () => {
    const client = new FakeSofiaForgetAuditPersistenceClient();
    const repository = new DrizzleSofiaForgetAuditRepository(client);

    await repository.record(createEvent({
      payload: {
        ...createEvent().payload,
        metadataKeys: ['token', 'source'],
        reason: 'forget conteudo bruto email pessoa@example.com token=hidden-value',
      },
    }));

    const serialized = JSON.stringify(client.rows);

    expect(serialized).toContain('[redacted-metadata-key]');
    expect(serialized).toContain('source');
    expect(serialized).not.toContain('pessoa@example.com');
    expect(serialized).not.toContain('hidden-value');
    expect(serialized).not.toContain('conteudo bruto');
    expect(serialized).not.toContain('embedding');
  });

  it('normalizes database errors', async () => {
    const repository = new DrizzleSofiaForgetAuditRepository(new FakeSofiaForgetAuditPersistenceClient(true));

    await expect(repository.record(createEvent())).rejects.toBeInstanceOf(SofiaForgetAuditUnavailableError);
    await expect(repository.listByTenant('tenant_1')).rejects.toMatchObject({
      code: 'SOFIA_FORGET_AUDIT_UNAVAILABLE',
      message: 'Sofia forget audit persistence is unavailable.',
    });
  });

  it('records persistable events for successful forget use case', async () => {
    const client = new FakeSofiaForgetAuditPersistenceClient();
    const repository = new DrizzleSofiaForgetAuditRepository(client);
    const useCase = new RequestSofiaForgetUseCase(repository);

    const result = await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
    }));

    expect(result.success).toBe(true);
    expect(client.rows.map((row) => row.status)).toEqual([
      'requested',
      'validated',
      'scheduled',
    ]);
    expect(client.rows.every((row) => row.physicalDeleteExecuted === false)).toBe(true);
  });

  it('records persistable events for denied forget use case', async () => {
    const client = new FakeSofiaForgetAuditPersistenceClient();
    const repository = new DrizzleSofiaForgetAuditRepository(client);
    const useCase = new RequestSofiaForgetUseCase(repository);

    const result = await useCase.execute(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'tenant',
      explicitAllowTenantWide: false,
      authorization: {
        userId: 'user-1',
        tenantId: 'tenant_1',
        permissions: ['sofia:forget:tenant'],
      },
    }));

    expect(result).toMatchObject({
      success: false,
      status: 'denied',
      code: 'SOFIA_FORGET_TENANT_WIDE_DENIED',
    });
    expect(client.rows.map((row) => row.status)).toEqual(['requested', 'denied']);
  });
});
