import { randomUUID } from 'node:crypto';

import type {
  AccountFlowRepository,
  ClaimToken,
  CreateClaimTokenInput,
  CreateOtpChallengeInput,
  CreatePasswordResetTokenInput,
  CreateTeamInvitationInput,
  OtpChallenge,
  PasswordResetToken,
  TeamInvitation,
} from './account-flow.types.js';

export type InMemoryAccountFlowRepositoryData = {
  passwordResetTokens?: PasswordResetToken[];
  otpChallenges?: OtpChallenge[];
  claimTokens?: ClaimToken[];
  teamInvitations?: TeamInvitation[];
};

export class InMemoryAccountFlowRepository implements AccountFlowRepository {
  private readonly passwordResetTokens: PasswordResetToken[];
  private readonly otpChallenges: OtpChallenge[];
  private readonly claimTokens: ClaimToken[];
  private readonly teamInvitations: TeamInvitation[];

  constructor(data: InMemoryAccountFlowRepositoryData = {}) {
    this.passwordResetTokens = [...(data.passwordResetTokens ?? [])];
    this.otpChallenges = [...(data.otpChallenges ?? [])];
    this.claimTokens = [...(data.claimTokens ?? [])];
    this.teamInvitations = [...(data.teamInvitations ?? [])];
  }

  async createPasswordResetToken(input: CreatePasswordResetTokenInput): Promise<PasswordResetToken> {
    const now = new Date().toISOString();
    const token: PasswordResetToken = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      status: 'pending',
      attempts: 0,
      maxAttempts: input.maxAttempts,
      expiresAt: input.expiresAt.toISOString(),
      createdAt: now,
      updatedAt: now,
    };
    this.passwordResetTokens.push(token);

    return token;
  }

  async revokePendingPasswordResetTokensForUser(userId: string, revokedAt = new Date()): Promise<number> {
    let count = 0;
    for (let index = 0; index < this.passwordResetTokens.length; index += 1) {
      const token = this.passwordResetTokens[index];
      if (token?.userId === userId && token.status === 'pending') {
        this.passwordResetTokens[index] = {
          ...token,
          status: 'revoked',
          revokedAt: revokedAt.toISOString(),
          updatedAt: revokedAt.toISOString(),
        };
        count += 1;
      }
    }
    return count;
  }

  async getPasswordResetTokenByHash(tokenHash: string): Promise<PasswordResetToken | undefined> {
    return this.passwordResetTokens.find((token) => token.tokenHash === tokenHash);
  }

  async incrementPasswordResetAttempts(tokenHash: string): Promise<PasswordResetToken | undefined> {
    return this.updatePasswordResetToken(tokenHash, (token) => ({
      ...token,
      attempts: token.attempts + 1,
      updatedAt: new Date().toISOString(),
    }));
  }

  async consumePasswordResetToken(tokenHash: string, consumedAt = new Date()): Promise<PasswordResetToken | undefined> {
    return this.updatePasswordResetToken(tokenHash, (token) => ({
      ...token,
      status: 'consumed',
      consumedAt: consumedAt.toISOString(),
      updatedAt: consumedAt.toISOString(),
    }), (token) => token.status === 'pending' && new Date(token.expiresAt).getTime() > consumedAt.getTime());
  }

  async revokePasswordResetToken(tokenHash: string, revokedAt = new Date()): Promise<PasswordResetToken | undefined> {
    return this.updatePasswordResetToken(tokenHash, (token) => ({
      ...token,
      status: 'revoked',
      revokedAt: revokedAt.toISOString(),
      updatedAt: revokedAt.toISOString(),
    }));
  }

  async createOtpChallenge(input: CreateOtpChallengeInput): Promise<OtpChallenge> {
    const now = new Date().toISOString();
    const challenge: OtpChallenge = {
      id: randomUUID(),
      emailHash: input.emailHash,
      purpose: input.purpose,
      otpHash: input.otpHash,
      status: 'pending',
      attempts: 0,
      maxAttempts: input.maxAttempts,
      expiresAt: input.expiresAt.toISOString(),
      createdAt: now,
      updatedAt: now,
    };
    this.otpChallenges.push(challenge);

    return challenge;
  }

  async getLatestOtpChallenge(input: { emailHash: string; purpose: string }): Promise<OtpChallenge | undefined> {
    return this.otpChallenges
      .map((challenge, insertionOrder) => ({ challenge, insertionOrder }))
      .filter(({ challenge }) => challenge.emailHash === input.emailHash && challenge.purpose === input.purpose)
      .sort((a, b) => (
        new Date(b.challenge.createdAt).getTime() - new Date(a.challenge.createdAt).getTime()
        || b.insertionOrder - a.insertionOrder
      ))[0]?.challenge;
  }

  async incrementOtpAttempts(challengeId: string): Promise<OtpChallenge | undefined> {
    return this.updateOtpChallenge(challengeId, (challenge) => ({
      ...challenge,
      attempts: challenge.attempts + 1,
      updatedAt: new Date().toISOString(),
    }));
  }

  async consumeOtpChallenge(challengeId: string, consumedAt = new Date()): Promise<OtpChallenge | undefined> {
    return this.updateOtpChallenge(challengeId, (challenge) => ({
      ...challenge,
      status: 'consumed',
      consumedAt: consumedAt.toISOString(),
      updatedAt: consumedAt.toISOString(),
    }), (challenge) => challenge.status === 'pending' && new Date(challenge.expiresAt).getTime() > consumedAt.getTime());
  }

  async revokeOtpChallenge(challengeId: string, revokedAt = new Date()): Promise<OtpChallenge | undefined> {
    return this.updateOtpChallenge(challengeId, (challenge) => ({
      ...challenge,
      status: 'revoked',
      revokedAt: revokedAt.toISOString(),
      updatedAt: revokedAt.toISOString(),
    }));
  }

  async createClaimToken(input: CreateClaimTokenInput): Promise<ClaimToken> {
    const now = new Date().toISOString();
    const existing = await this.getClaimTokenByHash(input.tokenHash);
    const claim: ClaimToken = {
      id: existing?.id ?? randomUUID(),
      tokenHash: input.tokenHash,
      tenantId: input.tenantId,
      companyId: input.companyId,
      companyName: input.companyName,
      status: 'pending',
      expiresAt: input.expiresAt.toISOString(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.replaceClaimToken(claim);
    } else {
      this.claimTokens.push(claim);
    }

    return claim;
  }

  async getClaimTokenByHash(tokenHash: string): Promise<ClaimToken | undefined> {
    return this.claimTokens.find((claim) => claim.tokenHash === tokenHash);
  }

  async acceptClaimToken(tokenHash: string, acceptedByEmailHash: string, acceptedAt = new Date()): Promise<ClaimToken | undefined> {
    return this.updateClaimToken(tokenHash, (claim) => ({
      ...claim,
      status: 'accepted',
      acceptedByEmailHash,
      consumedAt: acceptedAt.toISOString(),
      updatedAt: acceptedAt.toISOString(),
    }), (claim) => claim.status === 'pending' && new Date(claim.expiresAt).getTime() > acceptedAt.getTime());
  }

  async revokeClaimToken(tokenHash: string, revokedAt = new Date()): Promise<ClaimToken | undefined> {
    return this.updateClaimToken(tokenHash, (claim) => ({
      ...claim,
      status: 'revoked',
      revokedAt: revokedAt.toISOString(),
      updatedAt: revokedAt.toISOString(),
    }));
  }

  async createTeamInvitation(input: CreateTeamInvitationInput): Promise<TeamInvitation> {
    const now = new Date().toISOString();
    const previous = this.teamInvitations.filter((item) => item.status === 'pending' && item.tokenHash !== input.tokenHash
      && item.tenantId === input.tenantId && item.companyId === input.companyId && item.userId === input.userId);
    for (const { tokenHash } of previous) await this.revokeTeamInvitation(tokenHash);
    const existing = await this.getTeamInvitationByHash(input.tokenHash);
    const invitation: TeamInvitation = {
      id: existing?.id ?? randomUUID(),
      tokenHash: input.tokenHash,
      tenantId: input.tenantId,
      companyId: input.companyId,
      userId: input.userId,
      invitedEmailHash: input.invitedEmailHash,
      invitedByUserId: input.invitedByUserId,
      role: input.role,
      status: 'pending',
      expiresAt: input.expiresAt.toISOString(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.replaceTeamInvitation(invitation);
    } else {
      this.teamInvitations.push(invitation);
    }

    return invitation;
  }

  async getTeamInvitationByHash(tokenHash: string): Promise<TeamInvitation | undefined> {
    return this.teamInvitations.find((invitation) => invitation.tokenHash === tokenHash);
  }

  async acceptTeamInvitation(tokenHash: string, acceptedAt = new Date()): Promise<TeamInvitation | undefined> {
    return this.updateTeamInvitation(tokenHash, (invitation) => ({
      ...invitation,
      status: 'accepted',
      consumedAt: acceptedAt.toISOString(),
      updatedAt: acceptedAt.toISOString(),
    }), (invitation) => invitation.status === 'pending' && new Date(invitation.expiresAt).getTime() > acceptedAt.getTime());
  }

  async revokeTeamInvitation(tokenHash: string, revokedAt = new Date()): Promise<TeamInvitation | undefined> {
    return this.updateTeamInvitation(tokenHash, (invitation) => ({
      ...invitation,
      status: 'revoked',
      revokedAt: revokedAt.toISOString(),
      updatedAt: revokedAt.toISOString(),
    }));
  }

  private updatePasswordResetToken(
    tokenHash: string,
    update: (token: PasswordResetToken) => PasswordResetToken,
    predicate: (token: PasswordResetToken) => boolean = () => true,
  ): PasswordResetToken | undefined {
    const index = this.passwordResetTokens.findIndex((token) => token.tokenHash === tokenHash);
    if (index < 0) {
      return undefined;
    }

    const current = this.passwordResetTokens[index];
    if (!current || !predicate(current)) {
      return undefined;
    }

    const updated = update(current);
    this.passwordResetTokens[index] = updated;

    return updated;
  }

  private updateOtpChallenge(
    challengeId: string,
    update: (challenge: OtpChallenge) => OtpChallenge,
    predicate: (challenge: OtpChallenge) => boolean = () => true,
  ): OtpChallenge | undefined {
    const index = this.otpChallenges.findIndex((challenge) => challenge.id === challengeId);
    if (index < 0) {
      return undefined;
    }

    const current = this.otpChallenges[index];
    if (!current || !predicate(current)) {
      return undefined;
    }

    const updated = update(current);
    this.otpChallenges[index] = updated;

    return updated;
  }

  private updateClaimToken(
    tokenHash: string,
    update: (claim: ClaimToken) => ClaimToken,
    predicate: (claim: ClaimToken) => boolean = () => true,
  ): ClaimToken | undefined {
    const existing = this.claimTokens.find((claim) => claim.tokenHash === tokenHash);
    if (!existing || !predicate(existing)) {
      return undefined;
    }

    const updated = update(existing);
    this.replaceClaimToken(updated);

    return updated;
  }

  private replaceClaimToken(claim: ClaimToken): void {
    const index = this.claimTokens.findIndex((entry) => entry.tokenHash === claim.tokenHash);
    if (index >= 0) {
      this.claimTokens[index] = claim;
    }
  }

  private updateTeamInvitation(
    tokenHash: string,
    update: (invitation: TeamInvitation) => TeamInvitation,
    predicate: (invitation: TeamInvitation) => boolean = () => true,
  ): TeamInvitation | undefined {
    const existing = this.teamInvitations.find((invitation) => invitation.tokenHash === tokenHash);
    if (!existing || !predicate(existing)) {
      return undefined;
    }

    const updated = update(existing);
    this.replaceTeamInvitation(updated);

    return updated;
  }

  private replaceTeamInvitation(invitation: TeamInvitation): void {
    const index = this.teamInvitations.findIndex((entry) => entry.tokenHash === invitation.tokenHash);
    if (index >= 0) {
      this.teamInvitations[index] = invitation;
    }
  }
}
