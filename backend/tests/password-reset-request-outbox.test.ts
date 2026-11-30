import { describe, expect, it, vi } from 'vitest';

import { InMemoryAccountFlowRepository } from '../api/src/auth/account-flows/in-memory-account-flow.repository.js';
import { AccountFlowService } from '../api/src/auth/account-flows/account-flow.service.js';

function fakeDatabase() {
  let inserted: Record<string, unknown> | undefined;
  const database = {
    getClient: () => ({
      insert: () => ({
        values: (value: Record<string, unknown>) => {
          inserted = value;
          return {
            execute: async () => undefined,
          };
        },
      }),
    }),
  };

  return {
    database,
    get inserted() {
      return inserted;
    },
  };
}

describe('password reset request outbox boundary', () => {
  it('enqueues the request and leaves token creation to the worker', async () => {
    const database = fakeDatabase();
    const repository = new InMemoryAccountFlowRepository();
    const service = new AccountFlowService(repository);
    const recordAttempt = vi.fn(async () => undefined);

    const result = await service.requestPasswordReset(
      { email: 'user-1@dz23.com.br' },
      {
        users: { getUserByEmail: async () => ({ id: 'user-1', email: 'user-1@dz23.com.br' }) },
        credentials: {} as never,
        attempts: { recordAttempt },
        passwordVerifier: {} as never,
        database: database.database as never,
      },
    );

    expect(result).toMatchObject({ accepted: true });
    expect(database.inserted).toMatchObject({
      recipientEmail: 'user-1@dz23.com.br',
      state: 'pending',
      attemptCount: 0,
      deliveryKind: 'password_reset',
    });
    await expect(repository.getPasswordResetTokenByHash('any-token-hash')).resolves.toBeUndefined();
    expect(recordAttempt).toHaveBeenCalledOnce();
  });
});
