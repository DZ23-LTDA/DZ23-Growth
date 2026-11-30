import { describe, expect, it } from 'vitest';

import {
  AccountFlowsUnavailableError,
  DrizzleAccountFlowRepository,
} from '../api/src/auth/account-flows/account-flow.persistence.js';

import type { AccountFlowPersistenceClient } from '../api/src/auth/account-flows/account-flow.persistence.js';

/**
 * Regressão do incidente de 2026-11-09.
 *
 * Em produção o banco respondia `permission denied for table users` (código
 * 42501) e a API respondia `ACCOUNT_FLOWS_UNAVAILABLE` genérico. Sem a causa,
 * ninguém descobriu em minutos o que era óbvio no banco: faltava GRANT. Estes
 * testes exigem que a causa sobreviva ao embrulho.
 */
function clientThatFailsWith(error: unknown): AccountFlowPersistenceClient {
  return {
    createPasswordResetToken: () => Promise.reject(error),
  } as unknown as AccountFlowPersistenceClient;
}

describe('normalizeAccountFlowError preserva a causa real', () => {
  it('mantém a mensagem do erro original', async () => {
    const repository = new DrizzleAccountFlowRepository(
      clientThatFailsWith(new Error('permission denied for table users')),
    );

    await expect(
      repository.createPasswordResetToken({
        userId: 'user-id',
        tokenHash: 'hash',
        expiresAt: new Date('2026-11-09T10:00:00.000Z'),
        maxAttempts: 5,
      }),
    ).rejects.toThrow(/permission denied for table users/);
  });

  it('expõe o código do driver (42501) em causeCode', async () => {
    const pgError = Object.assign(new Error('permission denied for table users'), { code: '42501' });
    const repository = new DrizzleAccountFlowRepository(clientThatFailsWith(pgError));

    const thrown = await expectError(
      repository.createPasswordResetToken({
        userId: 'user-id',
        tokenHash: 'hash',
        expiresAt: new Date('2026-11-09T10:00:00.000Z'),
        maxAttempts: 5,
      }),
    );

    expect(thrown).toBeInstanceOf(AccountFlowsUnavailableError);
    expect((thrown as AccountFlowsUnavailableError).causeCode).toBe('42501');
    expect(thrown.message).toContain('código 42501');
  });

  it('mantém o erro original em `cause`', async () => {
    const original = new Error('relation "dz23_api.users" does not exist');
    const repository = new DrizzleAccountFlowRepository(clientThatFailsWith(original));

    const thrown = await expectError(
      repository.createPasswordResetToken({
        userId: 'user-id',
        tokenHash: 'hash',
        expiresAt: new Date('2026-11-09T10:00:00.000Z'),
        maxAttempts: 5,
      }),
    );

    expect(thrown).toBeInstanceOf(AccountFlowsUnavailableError);
    expect((thrown as AccountFlowsUnavailableError).cause).toBe(original);
  });

  it('não embrulha de novo o que já é AccountFlowsUnavailableError', async () => {
    const existing = new AccountFlowsUnavailableError('já normalizado');
    const repository = new DrizzleAccountFlowRepository(clientThatFailsWith(existing));

    const thrown = await expectError(
      repository.createPasswordResetToken({
        userId: 'user-id',
        tokenHash: 'hash',
        expiresAt: new Date('2026-11-09T10:00:00.000Z'),
        maxAttempts: 5,
      }),
    );

    expect(thrown).toBe(existing);
  });

  it('preserva a causa de um erro não-Error (string lançada)', async () => {
    const repository = new DrizzleAccountFlowRepository(clientThatFailsWith('connection terminated'));

    const thrown = await expectError(
      repository.createPasswordResetToken({
        userId: 'user-id',
        tokenHash: 'hash',
        expiresAt: new Date('2026-11-09T10:00:00.000Z'),
        maxAttempts: 5,
      }),
    );

    expect(thrown).toBeInstanceOf(AccountFlowsUnavailableError);
    expect(thrown.message).toContain('connection terminated');
  });
});

async function expectError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }

  throw new Error('esperava que a promise rejeitasse');
}
