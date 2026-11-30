export const accountFlowStatuses = ['pending', 'consumed', 'revoked', 'expired'] as const;

export type AccountFlowStatus = typeof accountFlowStatuses[number];

export type PasswordResetToken = {
  id: string;
  userId: string;
  tokenHash: string;
  status: AccountFlowStatus;
  attempts: number;
  maxAttempts: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  consumedAt?: string;
  revokedAt?: string;
};

export type CreatePasswordResetTokenInput = {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  maxAttempts: number;
};

export type OtpChallenge = {
  id: string;
  emailHash: string;
  purpose: string;
  otpHash: string;
  status: AccountFlowStatus;
  attempts: number;
  maxAttempts: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  consumedAt?: string;
  revokedAt?: string;
};

export type CreateOtpChallengeInput = {
  emailHash: string;
  purpose: string;
  otpHash: string;
  expiresAt: Date;
  maxAttempts: number;
};

export type ClaimToken = {
  id: string;
  tokenHash: string;
  tenantId: string;
  companyId: string;
  companyName: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  acceptedByEmailHash?: string;
  consumedAt?: string;
  revokedAt?: string;
};

export type CreateClaimTokenInput = {
  tokenHash: string;
  tenantId: string;
  companyId: string;
  companyName: string;
  expiresAt: Date;
};

export type TeamInvitation = {
  id: string;
  tokenHash: string;
  tenantId: string;
  companyId: string;
  userId: string;
  invitedEmailHash: string;
  invitedByUserId: string;
  role: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  consumedAt?: string;
  revokedAt?: string;
};

export type CreateTeamInvitationInput = {
  tokenHash: string;
  tenantId: string;
  companyId: string;
  userId: string;
  invitedEmailHash: string;
  invitedByUserId: string;
  role: string;
  expiresAt: Date;
};

export interface PasswordResetTokenRepository {
  createPasswordResetToken(input: CreatePasswordResetTokenInput): Promise<PasswordResetToken>;
  revokePendingPasswordResetTokensForUser(userId: string, revokedAt?: Date): Promise<number>;
  getPasswordResetTokenByHash(tokenHash: string): Promise<PasswordResetToken | undefined>;
  incrementPasswordResetAttempts(tokenHash: string): Promise<PasswordResetToken | undefined>;
  consumePasswordResetToken(tokenHash: string, consumedAt?: Date): Promise<PasswordResetToken | undefined>;
  revokePasswordResetToken(tokenHash: string, revokedAt?: Date): Promise<PasswordResetToken | undefined>;
}

export interface OtpChallengeRepository {
  createOtpChallenge(input: CreateOtpChallengeInput): Promise<OtpChallenge>;
  getLatestOtpChallenge(input: { emailHash: string; purpose: string }): Promise<OtpChallenge | undefined>;
  incrementOtpAttempts(challengeId: string): Promise<OtpChallenge | undefined>;
  consumeOtpChallenge(challengeId: string, consumedAt?: Date): Promise<OtpChallenge | undefined>;
  revokeOtpChallenge(challengeId: string, revokedAt?: Date): Promise<OtpChallenge | undefined>;
}

export interface ClaimTokenRepository {
  createClaimToken(input: CreateClaimTokenInput): Promise<ClaimToken>;
  getClaimTokenByHash(tokenHash: string): Promise<ClaimToken | undefined>;
  acceptClaimToken(tokenHash: string, acceptedByEmailHash: string, acceptedAt?: Date): Promise<ClaimToken | undefined>;
  revokeClaimToken(tokenHash: string, revokedAt?: Date): Promise<ClaimToken | undefined>;
}

export interface TeamInvitationRepository {
  createTeamInvitation(input: CreateTeamInvitationInput): Promise<TeamInvitation>;
  getTeamInvitationByHash(tokenHash: string): Promise<TeamInvitation | undefined>;
  acceptTeamInvitation(tokenHash: string, acceptedAt?: Date): Promise<TeamInvitation | undefined>;
  revokeTeamInvitation(tokenHash: string, revokedAt?: Date): Promise<TeamInvitation | undefined>;
}

export interface AccountFlowRepository
  extends PasswordResetTokenRepository,
    OtpChallengeRepository,
    ClaimTokenRepository,
    TeamInvitationRepository {}
