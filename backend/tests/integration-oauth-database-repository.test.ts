import { describe, expect, it, vi } from 'vitest';

import type { DatabaseService } from '../api/src/database/index.js';
import {
  DrizzleIntegrationOAuthAuditRecorder,
  DrizzleIntegrationOAuthGrantRepository,
} from '../api/src/integration-connections/drizzle-integration-oauth.repository.js';

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  companyId: '22222222-2222-4222-8222-222222222222',
};

describe('integration OAuth database tenant isolation', () => {
  it('reads grants only inside DatabaseService.withTenantScope', async () => {
    const where = vi.fn(async () => []);
    const transaction = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({ where })),
      })),
    };
    const withTenantScope = vi.fn(
      async (receivedScope: typeof scope, handler: (tx: typeof transaction) => Promise<unknown>) =>
        handler(transaction),
    );
    const database = {
      withTenantScope,
      getClient: vi.fn(() => {
        throw new Error('unscoped database access');
      }),
    } as unknown as DatabaseService;

    await expect(
      new DrizzleIntegrationOAuthGrantRepository(database).find(scope, 'google_workspace'),
    ).resolves.toBeNull();

    expect(withTenantScope).toHaveBeenCalledWith(scope, expect.any(Function));
  });

  it('records audit events inside the same tenant transaction', async () => {
    const values = vi.fn(async () => undefined);
    const transaction = { insert: vi.fn(() => ({ values })) };
    const withTenantScope = vi.fn(
      async (receivedScope: typeof scope, handler: (tx: typeof transaction) => Promise<unknown>) =>
        handler(transaction),
    );
    const database = {
      withTenantScope,
      getClient: vi.fn(() => {
        throw new Error('unscoped database access');
      }),
    } as unknown as DatabaseService;
    const event = {
      ...scope,
      actorId: '33333333-3333-4333-8333-333333333333',
      providerId: 'google_workspace',
      operation: 'authorize_start' as const,
      outcome: 'success' as const,
      occurredAt: new Date('2026-08-10T22:00:00.000Z'),
    };

    await new DrizzleIntegrationOAuthAuditRecorder(database).record(event);

    expect(withTenantScope).toHaveBeenCalledWith(event, expect.any(Function));
    expect(values).toHaveBeenCalledTimes(1);
  });
});
