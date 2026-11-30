import { describe, expect, it, vi } from 'vitest';

import { DrizzleUserPersistenceClient } from '../api/src/users/repositories/user.database-client.js';

import type { DatabaseService } from '../api/src/database/index.js';

const fullUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'owner@example.com',
  name: 'Owner',
  status: 'active',
  avatar_url: null,
  phone: null,
  locale: 'pt-BR',
  timezone: 'America/Sao_Paulo',
  created_at: '2026-10-09T10:00:00.000Z',
  updated_at: '2026-10-09T10:00:00.000Z',
};

function persistence(rows: unknown[][]) {
  const execute = vi.fn(async () => ({ rows: rows.shift() ?? [] }));
  const database = {
    getClient: () => ({
      execute,
      select: () => { throw new Error('DIRECT_USERS_SELECT_FORBIDDEN'); },
      insert: () => { throw new Error('DIRECT_USERS_INSERT_FORBIDDEN'); },
      update: () => { throw new Error('DIRECT_USERS_UPDATE_FORBIDDEN'); },
    }),
  } as unknown as DatabaseService;
  return { client: new DrizzleUserPersistenceClient(database), execute };
}

describe('DrizzleUserPersistenceClient', () => {
  it('resolves user identities exclusively through the security-definer lookup functions', async () => {
    const { client, execute } = persistence([[fullUser], [fullUser]]);
    await expect(client.findUserById(fullUser.id)).resolves.toMatchObject({
      id: fullUser.id,
      email: fullUser.email,
      createdAt: new Date(fullUser.created_at),
    });
    await expect(client.findUserByEmail(fullUser.email)).resolves.toMatchObject({ id: fullUser.id });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('uses constrained RPCs for create, activation and profile updates, then reloads the full user', async () => {
    const pending = { ...fullUser, status: 'pending' };
    const { client, execute } = persistence([
      [{ id: fullUser.id }], [pending],
      [{ id: fullUser.id }], [fullUser],
      [{ id: fullUser.id }], [{ ...fullUser, name: 'Owner Updated' }],
    ]);
    await expect(client.insertUser({ email: fullUser.email, name: fullUser.name, status: 'pending' }))
      .resolves.toMatchObject({ status: 'pending' });
    await expect(client.updateUserStatus({ userId: fullUser.id, status: 'active' }))
      .resolves.toMatchObject({ status: 'active' });
    await expect(client.updateUserProfile({
      userId: fullUser.id,
      displayName: 'Owner Updated',
      phone: null,
      avatarUrl: null,
      locale: 'pt-BR',
      timezone: 'America/Sao_Paulo',
    })).resolves.toMatchObject({ name: 'Owner Updated' });
    expect(execute).toHaveBeenCalledTimes(6);
  });

  it('fails closed for write transitions outside the constrained RPC contracts', async () => {
    const { client, execute } = persistence([]);
    await expect(client.insertUser({ email: fullUser.email, name: fullUser.name, status: 'active' }))
      .rejects.toThrow('USER_CREATE_STATUS_UNSUPPORTED');
    await expect(client.updateUserStatus({ userId: fullUser.id, status: 'inactive' }))
      .rejects.toThrow('USER_STATUS_TRANSITION_UNSUPPORTED');
    expect(execute).not.toHaveBeenCalled();
  });
});
