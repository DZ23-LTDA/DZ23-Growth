import { describe, expect, it, vi } from 'vitest';

import {
  AccountFlowsUnavailableError,
  DrizzleAccountFlowRepository,
  type AccountFlowPersistenceClient,
  type ClaimTokenPersistenceRow,
  type OtpChallengePersistenceRow,
  type PasswordResetTokenPersistenceRow,
  type TeamInvitationPersistenceRow,
} from '../api/src/auth/account-flows/account-flow.persistence.js';

const createdAt = new Date('2026-07-29T10:00:00.000Z');
const updatedAt = new Date('2026-07-29T10:01:00.000Z');
const expiresAt = new Date('2026-07-29T11:00:00.000Z');
const consumedAt = new Date('2026-07-29T10:05:00.000Z');
const revokedAt = new Date('2026-07-29T10:06:00.000Z');

const passwordRow: PasswordResetTokenPersistenceRow = {
  id: 'password-reset-id', userId: 'user-id', tokenHash: 'reset-hash', status: 'consumed',
  attempts: 1, maxAttempts: 5, expiresAt, createdAt, updatedAt, consumedAt, revokedAt,
};
const otpRow: OtpChallengePersistenceRow = {
  id: 'otp-id', emailHash: 'email-hash', purpose: 'login', otpHash: 'otp-hash', status: 'pending',
  attempts: 2, maxAttempts: 5, expiresAt, createdAt, updatedAt, consumedAt, revokedAt,
};
const claimRow: ClaimTokenPersistenceRow = {
  id: 'claim-id', tokenHash: 'claim-hash', tenantId: 'tenant-id', companyId: 'company-id',
  companyName: 'Empresa', status: 'accepted', acceptedByEmailHash: 'accepted-email-hash',
  expiresAt, createdAt, updatedAt, consumedAt, revokedAt,
};
const invitationRow: TeamInvitationPersistenceRow = {
  id: 'invitation-id', tokenHash: 'invitation-hash', tenantId: 'tenant-id', companyId: 'company-id',
  userId: 'user-id', invitedEmailHash: 'invited-email-hash', invitedByUserId: 'admin-id', role: 'member',
  status: 'accepted', expiresAt, createdAt, updatedAt, consumedAt, revokedAt,
};

function client(overrides: Partial<AccountFlowPersistenceClient> = {}): AccountFlowPersistenceClient {
  return {
    createPasswordResetToken: vi.fn(async () => passwordRow),
    findPasswordResetTokenByHash: vi.fn(async () => passwordRow),
    incrementPasswordResetAttempts: vi.fn(async () => passwordRow),
    consumePasswordResetToken: vi.fn(async () => passwordRow),
    revokePasswordResetToken: vi.fn(async () => passwordRow),
    createOtpChallenge: vi.fn(async () => otpRow),
    findLatestOtpChallenge: vi.fn(async () => otpRow),
    incrementOtpAttempts: vi.fn(async () => otpRow),
    consumeOtpChallenge: vi.fn(async () => otpRow),
    revokeOtpChallenge: vi.fn(async () => otpRow),
    createClaimToken: vi.fn(async () => claimRow),
    findClaimTokenByHash: vi.fn(async () => claimRow),
    acceptClaimToken: vi.fn(async () => claimRow),
    revokeClaimToken: vi.fn(async () => claimRow),
    createTeamInvitation: vi.fn(async () => invitationRow),
    findTeamInvitationByHash: vi.fn(async () => invitationRow),
    acceptTeamInvitation: vi.fn(async () => invitationRow),
    revokeTeamInvitation: vi.fn(async () => invitationRow),
    ...overrides,
  };
}

describe('DrizzleAccountFlowRepository', () => {
  it('maps password reset writes, reads and optional timestamps', async () => {
    const persistence = client();
    const repository = new DrizzleAccountFlowRepository(persistence);
    const input = { userId: 'user-id', tokenHash: 'reset-hash', maxAttempts: 5, expiresAt };

    await expect(repository.createPasswordResetToken(input)).resolves.toMatchObject({
      id: 'password-reset-id', status: 'consumed', expiresAt: expiresAt.toISOString(),
      consumedAt: consumedAt.toISOString(), revokedAt: revokedAt.toISOString(),
    });
    await expect(repository.getPasswordResetTokenByHash('reset-hash')).resolves.toMatchObject({ attempts: 1 });
    await expect(repository.incrementPasswordResetAttempts('reset-hash')).resolves.toMatchObject({ maxAttempts: 5 });
    await expect(repository.consumePasswordResetToken('reset-hash')).resolves.toMatchObject({ status: 'consumed' });
    await expect(repository.revokePasswordResetToken('reset-hash')).resolves.toMatchObject({ status: 'consumed' });
    expect(persistence.consumePasswordResetToken).toHaveBeenCalledWith('reset-hash', expect.any(Date));
    expect(persistence.revokePasswordResetToken).toHaveBeenCalledWith('reset-hash', expect.any(Date));
  });

  it('maps OTP lifecycle methods', async () => {
    const persistence = client();
    const repository = new DrizzleAccountFlowRepository(persistence);
    const input = { emailHash: 'email-hash', purpose: 'login', otpHash: 'otp-hash', maxAttempts: 5, expiresAt };

    await expect(repository.createOtpChallenge(input)).resolves.toMatchObject({ id: 'otp-id', purpose: 'login' });
    await expect(repository.getLatestOtpChallenge({ emailHash: 'email-hash', purpose: 'login' })).resolves.toMatchObject({ attempts: 2 });
    await expect(repository.incrementOtpAttempts('otp-id')).resolves.toMatchObject({ otpHash: 'otp-hash' });
    await expect(repository.consumeOtpChallenge('otp-id')).resolves.toMatchObject({ consumedAt: consumedAt.toISOString() });
    await expect(repository.revokeOtpChallenge('otp-id')).resolves.toMatchObject({ revokedAt: revokedAt.toISOString() });
    expect(persistence.consumeOtpChallenge).toHaveBeenCalledWith('otp-id', expect.any(Date));
    expect(persistence.revokeOtpChallenge).toHaveBeenCalledWith('otp-id', expect.any(Date));
  });

  it('maps claim and invitation lifecycle methods', async () => {
    const persistence = client();
    const repository = new DrizzleAccountFlowRepository(persistence);
    const claimInput = { tokenHash: 'claim-hash', tenantId: 'tenant-id', companyId: 'company-id', companyName: 'Empresa', expiresAt };
    const invitationInput = { tokenHash: 'invitation-hash', tenantId: 'tenant-id', companyId: 'company-id', userId: 'user-id', invitedEmailHash: 'invited-email-hash', invitedByUserId: 'admin-id', role: 'member', expiresAt };

    await expect(repository.createClaimToken(claimInput)).resolves.toMatchObject({ acceptedByEmailHash: 'accepted-email-hash' });
    await expect(repository.getClaimTokenByHash('claim-hash')).resolves.toMatchObject({ tenantId: 'tenant-id' });
    await expect(repository.acceptClaimToken('claim-hash', 'accepted-email-hash')).resolves.toMatchObject({ status: 'accepted' });
    await expect(repository.revokeClaimToken('claim-hash')).resolves.toMatchObject({ companyId: 'company-id' });
    await expect(repository.createTeamInvitation(invitationInput)).resolves.toMatchObject({ role: 'member' });
    await expect(repository.getTeamInvitationByHash('invitation-hash')).resolves.toMatchObject({ userId: 'user-id' });
    await expect(repository.acceptTeamInvitation('invitation-hash')).resolves.toMatchObject({ status: 'accepted' });
    await expect(repository.revokeTeamInvitation('invitation-hash')).resolves.toMatchObject({ invitedByUserId: 'admin-id' });
    expect(persistence.acceptClaimToken).toHaveBeenCalledWith('claim-hash', 'accepted-email-hash', expect.any(Date));
    expect(persistence.acceptTeamInvitation).toHaveBeenCalledWith('invitation-hash', expect.any(Date));
  });

  it('returns undefined for missing rows across all optional reads and writes', async () => {
    const missing = vi.fn(async () => undefined);
    const repository = new DrizzleAccountFlowRepository(client({
      findPasswordResetTokenByHash: missing,
      incrementPasswordResetAttempts: missing,
      consumePasswordResetToken: missing,
      revokePasswordResetToken: missing,
      findLatestOtpChallenge: missing,
      incrementOtpAttempts: missing,
      consumeOtpChallenge: missing,
      revokeOtpChallenge: missing,
      findClaimTokenByHash: missing,
      acceptClaimToken: missing,
      revokeClaimToken: missing,
      findTeamInvitationByHash: missing,
      acceptTeamInvitation: missing,
      revokeTeamInvitation: missing,
    }));

    const results = await Promise.all([
      repository.getPasswordResetTokenByHash('missing'), repository.incrementPasswordResetAttempts('missing'),
      repository.consumePasswordResetToken('missing'), repository.revokePasswordResetToken('missing'),
      repository.getLatestOtpChallenge({ emailHash: 'missing', purpose: 'login' }), repository.incrementOtpAttempts('missing'),
      repository.consumeOtpChallenge('missing'), repository.revokeOtpChallenge('missing'), repository.getClaimTokenByHash('missing'),
      repository.acceptClaimToken('missing', 'email'), repository.revokeClaimToken('missing'),
      repository.getTeamInvitationByHash('missing'), repository.acceptTeamInvitation('missing'), repository.revokeTeamInvitation('missing'),
    ]);

    expect(results).toEqual(Array.from({ length: 14 }, () => undefined));
  });

  it('normalizes invalid statuses and database errors without leaking causes', async () => {
    const invalidStatus = { ...passwordRow, status: 'unexpected', consumedAt: null, revokedAt: null };
    const repository = new DrizzleAccountFlowRepository(client({
      findPasswordResetTokenByHash: vi.fn(async () => invalidStatus),
    }));
    await expect(repository.getPasswordResetTokenByHash('reset-hash')).resolves.toEqual(expect.objectContaining({
      status: 'revoked',
    }));

    const unavailable = new AccountFlowsUnavailableError('database offline');
    const preserved = new DrizzleAccountFlowRepository(client({
      findClaimTokenByHash: vi.fn(async () => { throw unavailable; }),
    }));
    await expect(preserved.getClaimTokenByHash('claim-hash')).rejects.toBe(unavailable);

    const sanitized = new DrizzleAccountFlowRepository(client({
      findTeamInvitationByHash: vi.fn(async () => { throw new Error('secret database detail'); }),
    }));
    await expect(sanitized.getTeamInvitationByHash('invitation-hash')).rejects.toMatchObject({
      name: 'AccountFlowsUnavailableError', code: 'ACCOUNT_FLOWS_UNAVAILABLE',
      message: 'Account flow repository is unavailable: secret database detail',
      cause: expect.objectContaining({ message: 'secret database detail' }),
    });
  });
});
