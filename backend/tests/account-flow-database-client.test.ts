import { describe, expect, it } from 'vitest';

import { DrizzleAccountFlowPersistenceClient } from '../api/src/auth/account-flows/account-flow.database-client.js';
import type { DatabaseService } from '../api/src/database/index.js';

const createdAt = new Date('2026-07-29T10:00:00.000Z');
const updatedAt = new Date('2026-07-29T10:01:00.000Z');
const expiresAt = new Date('2026-07-29T11:00:00.000Z');

class FakeDrizzleClient {
  rows: unknown[] = [];
  readonly writes: Array<Record<string, unknown>> = [];

  async transaction<T>(handler: (transaction: FakeDrizzleClient) => Promise<T>): Promise<T> {
    return handler(this);
  }

  async execute(): Promise<unknown[]> {
    return [];
  }

  select() {
    return { from: () => ({ where: () => ({ execute: async () => this.rows }) }) };
  }

  insert() {
    return {
      values: (value: Record<string, unknown>) => {
        this.writes.push(value);
        const returning = { returning: () => ({ execute: async () => this.rows }) };
        return { ...returning, onConflictDoUpdate: () => returning };
      },
    };
  }

  update() {
    return {
      set: (value: Record<string, unknown>) => {
        this.writes.push(value);
        return { where: () => ({ returning: () => ({ execute: async () => this.rows }) }) };
      },
    };
  }
}

function persistence(fake: FakeDrizzleClient, explicitClient?: FakeDrizzleClient) {
  const database = { getClient: () => fake } as unknown as DatabaseService;
  return explicitClient
    ? new DrizzleAccountFlowPersistenceClient(database, explicitClient as never)
    : new DrizzleAccountFlowPersistenceClient(database);
}

describe('DrizzleAccountFlowPersistenceClient', () => {
  it('executes the complete password reset lifecycle atomically', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    const row = {
      id: 'reset-id', userId: 'user-id', tokenHash: 'reset-hash', status: 'pending', attempts: 0,
      maxAttempts: 5, expiresAt, createdAt, updatedAt, consumedAt: null, revokedAt: null,
    };
    fake.rows = [row];

    await expect(client.createPasswordResetToken({ userId: 'user-id', tokenHash: 'reset-hash', maxAttempts: 5, expiresAt })).resolves.toMatchObject(row);
    await expect(client.findPasswordResetTokenByHash('reset-hash')).resolves.toMatchObject(row);
    await expect(client.incrementPasswordResetAttempts('reset-hash')).resolves.toMatchObject(row);
    await expect(client.consumePasswordResetToken('reset-hash', updatedAt)).resolves.toMatchObject(row);
    await expect(client.revokePasswordResetToken('reset-hash', updatedAt)).resolves.toMatchObject(row);
    expect(fake.writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ tokenHash: 'reset-hash', status: 'pending' }),
      expect.objectContaining({ status: 'consumed', consumedAt: updatedAt }),
      expect.objectContaining({ status: 'revoked', revokedAt: updatedAt }),
    ]));
  });

  it('executes the complete OTP lifecycle and selects the latest challenge', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    const older = {
      id: 'otp-old', emailHash: 'email-hash', purpose: 'login', otpHash: 'old-hash', status: 'pending',
      attempts: 0, maxAttempts: 5, expiresAt, createdAt, updatedAt, consumedAt: null, revokedAt: null,
    };
    const latest = { ...older, id: 'otp-new', otpHash: 'new-hash', createdAt: new Date(createdAt.getTime() + 1_000) };
    fake.rows = [older];
    await expect(client.createOtpChallenge({ emailHash: 'email-hash', purpose: 'login', otpHash: 'new-hash', maxAttempts: 5, expiresAt })).resolves.toMatchObject(older);
    fake.rows = [older, latest];
    await expect(client.findLatestOtpChallenge({ emailHash: 'email-hash', purpose: 'login' })).resolves.toMatchObject({ id: 'otp-new' });
    fake.rows = [latest];
    await expect(client.incrementOtpAttempts('otp-new')).resolves.toMatchObject(latest);
    await expect(client.consumeOtpChallenge('otp-new', updatedAt)).resolves.toMatchObject(latest);
    await expect(client.revokeOtpChallenge('otp-new', updatedAt)).resolves.toMatchObject(latest);
  });

  it('executes claim and invitation upserts and terminal transitions', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    const claim = {
      id: 'claim-id', tokenHash: 'claim-hash', tenantId: 'tenant-id', companyId: 'company-id', companyName: 'Empresa',
      status: 'pending', acceptedByEmailHash: null, expiresAt, createdAt, updatedAt, consumedAt: null, revokedAt: null,
    };
    const invitation = {
      id: 'invitation-id', tokenHash: 'invitation-hash', tenantId: 'tenant-id', companyId: 'company-id', userId: 'user-id',
      invitedEmailHash: 'email-hash', invitedByUserId: 'admin-id', role: 'member', status: 'pending', expiresAt,
      createdAt, updatedAt, consumedAt: null, revokedAt: null,
    };
    fake.rows = [claim];
    await expect(client.createClaimToken({ tokenHash: 'claim-hash', tenantId: 'tenant-id', companyId: 'company-id', companyName: 'Empresa', expiresAt })).resolves.toMatchObject(claim);
    await expect(client.findClaimTokenByHash('claim-hash')).resolves.toMatchObject(claim);
    await expect(client.acceptClaimToken('claim-hash', 'email-hash', updatedAt)).resolves.toMatchObject(claim);
    await expect(client.revokeClaimToken('claim-hash', updatedAt)).resolves.toMatchObject(claim);
    fake.rows = [invitation];
    await expect(client.createTeamInvitation({ tokenHash: 'invitation-hash', tenantId: 'tenant-id', companyId: 'company-id', userId: 'user-id', invitedEmailHash: 'email-hash', invitedByUserId: 'admin-id', role: 'member', expiresAt })).resolves.toMatchObject(invitation);
    await expect(client.findTeamInvitationByHash('invitation-hash')).resolves.toMatchObject(invitation);
    await expect(client.acceptTeamInvitation('invitation-hash', updatedAt)).resolves.toMatchObject(invitation);
    await expect(client.revokeTeamInvitation('invitation-hash', updatedAt)).resolves.toMatchObject(invitation);
  });

  it('returns undefined for misses and rejects writes without a returned row', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);

    await expect(client.findPasswordResetTokenByHash('missing')).resolves.toBeUndefined();
    await expect(client.incrementPasswordResetAttempts('missing')).resolves.toBeUndefined();
    await expect(client.consumePasswordResetToken('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.revokePasswordResetToken('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.findLatestOtpChallenge({ emailHash: 'missing', purpose: 'login' })).resolves.toBeUndefined();
    await expect(client.incrementOtpAttempts('missing')).resolves.toBeUndefined();
    await expect(client.consumeOtpChallenge('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.revokeOtpChallenge('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.findClaimTokenByHash('missing')).resolves.toBeUndefined();
    await expect(client.acceptClaimToken('missing', 'email-hash', updatedAt)).resolves.toBeUndefined();
    await expect(client.revokeClaimToken('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.findTeamInvitationByHash('missing')).resolves.toBeUndefined();
    await expect(client.acceptTeamInvitation('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.revokeTeamInvitation('missing', updatedAt)).resolves.toBeUndefined();
    await expect(client.createPasswordResetToken({ userId: 'user-id', tokenHash: 'missing', maxAttempts: 5, expiresAt })).rejects.toThrow('ACCOUNT_FLOW_WRITE_FAILED');
  });

  it('uses the explicitly injected database client for scheduler work', async () => {
    const appClient = new FakeDrizzleClient();
    const schedulerClient = new FakeDrizzleClient();
    schedulerClient.rows = [{
      id: 'reset-id', userId: 'user-id', tokenHash: 'reset-hash', status: 'pending', attempts: 0,
      maxAttempts: 5, expiresAt, createdAt, updatedAt, consumedAt: null, revokedAt: null,
    }];
    const client = persistence(appClient, schedulerClient);

    await expect(client.findPasswordResetTokenByHash('reset-hash')).resolves.toMatchObject({ id: 'reset-id' });
    expect(appClient.writes).toHaveLength(0);
    expect(schedulerClient.writes).toHaveLength(0);
  });

});
