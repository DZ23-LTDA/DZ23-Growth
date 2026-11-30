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

export type PasswordResetTokenPersistenceRow = {
  id: string;
  userId: string;
  tokenHash: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  consumedAt?: Date | null;
  revokedAt?: Date | null;
};

export type OtpChallengePersistenceRow = {
  id: string;
  emailHash: string;
  purpose: string;
  otpHash: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  consumedAt?: Date | null;
  revokedAt?: Date | null;
};

export type ClaimTokenPersistenceRow = {
  id: string;
  tokenHash: string;
  tenantId: string;
  companyId: string;
  companyName: string;
  status: string;
  acceptedByEmailHash?: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  consumedAt?: Date | null;
  revokedAt?: Date | null;
};

export type TeamInvitationPersistenceRow = {
  id: string;
  tokenHash: string;
  tenantId: string;
  companyId: string;
  userId: string;
  invitedEmailHash: string;
  invitedByUserId: string;
  role: string;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  consumedAt?: Date | null;
  revokedAt?: Date | null;
};

export interface AccountFlowPersistenceClient {
  createPasswordResetToken(input: CreatePasswordResetTokenInput): Promise<PasswordResetTokenPersistenceRow>;
  revokePendingPasswordResetTokensForUser(userId: string, revokedAt: Date): Promise<number>;
  findPasswordResetTokenByHash(tokenHash: string): Promise<PasswordResetTokenPersistenceRow | undefined>;
  incrementPasswordResetAttempts(tokenHash: string): Promise<PasswordResetTokenPersistenceRow | undefined>;
  consumePasswordResetToken(tokenHash: string, consumedAt: Date): Promise<PasswordResetTokenPersistenceRow | undefined>;
  revokePasswordResetToken(tokenHash: string, revokedAt: Date): Promise<PasswordResetTokenPersistenceRow | undefined>;
  createOtpChallenge(input: CreateOtpChallengeInput): Promise<OtpChallengePersistenceRow>;
  findLatestOtpChallenge(input: { emailHash: string; purpose: string }): Promise<OtpChallengePersistenceRow | undefined>;
  incrementOtpAttempts(challengeId: string): Promise<OtpChallengePersistenceRow | undefined>;
  consumeOtpChallenge(challengeId: string, consumedAt: Date): Promise<OtpChallengePersistenceRow | undefined>;
  revokeOtpChallenge(challengeId: string, revokedAt: Date): Promise<OtpChallengePersistenceRow | undefined>;
  createClaimToken(input: CreateClaimTokenInput): Promise<ClaimTokenPersistenceRow>;
  findClaimTokenByHash(tokenHash: string): Promise<ClaimTokenPersistenceRow | undefined>;
  acceptClaimToken(tokenHash: string, acceptedByEmailHash: string, acceptedAt: Date): Promise<ClaimTokenPersistenceRow | undefined>;
  revokeClaimToken(tokenHash: string, revokedAt: Date): Promise<ClaimTokenPersistenceRow | undefined>;
  createTeamInvitation(input: CreateTeamInvitationInput): Promise<TeamInvitationPersistenceRow>;
  findTeamInvitationByHash(tokenHash: string): Promise<TeamInvitationPersistenceRow | undefined>;
  acceptTeamInvitation(tokenHash: string, acceptedAt: Date): Promise<TeamInvitationPersistenceRow | undefined>;
  revokeTeamInvitation(tokenHash: string, revokedAt: Date): Promise<TeamInvitationPersistenceRow | undefined>;
}

export class AccountFlowsUnavailableError extends Error {
  readonly code = 'ACCOUNT_FLOWS_UNAVAILABLE';
  /**
   * Código da falha original (ex.: `42501` = insufficient_privilege do
   * PostgreSQL). Serve para o log e o healthcheck dizerem *por que* o
   * repositório caiu, sem expor a mensagem crua do banco ao cliente.
   */
  readonly causeCode?: string;

  constructor(
    message = 'Account flow repository is unavailable.',
    options?: { cause?: unknown; causeCode?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AccountFlowsUnavailableError';
    if (options?.causeCode !== undefined) {
      this.causeCode = options.causeCode;
    }
  }
}

export class DrizzleAccountFlowRepository implements AccountFlowRepository {
  constructor(private readonly client: AccountFlowPersistenceClient) {}

  async createPasswordResetToken(input: CreatePasswordResetTokenInput): Promise<PasswordResetToken> {
    try {
      return toPasswordResetToken(await this.client.createPasswordResetToken(input));
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async revokePendingPasswordResetTokensForUser(userId: string, revokedAt = new Date()): Promise<number> {
    try {
      return await this.client.revokePendingPasswordResetTokensForUser(userId, revokedAt);
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async getPasswordResetTokenByHash(tokenHash: string): Promise<PasswordResetToken | undefined> {
    try {
      const row = await this.client.findPasswordResetTokenByHash(tokenHash);

      return row ? toPasswordResetToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async incrementPasswordResetAttempts(tokenHash: string): Promise<PasswordResetToken | undefined> {
    try {
      const row = await this.client.incrementPasswordResetAttempts(tokenHash);

      return row ? toPasswordResetToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async consumePasswordResetToken(tokenHash: string, consumedAt = new Date()): Promise<PasswordResetToken | undefined> {
    try {
      const row = await this.client.consumePasswordResetToken(tokenHash, consumedAt);

      return row ? toPasswordResetToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async revokePasswordResetToken(tokenHash: string, revokedAt = new Date()): Promise<PasswordResetToken | undefined> {
    try {
      const row = await this.client.revokePasswordResetToken(tokenHash, revokedAt);

      return row ? toPasswordResetToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async createOtpChallenge(input: CreateOtpChallengeInput): Promise<OtpChallenge> {
    try {
      return toOtpChallenge(await this.client.createOtpChallenge(input));
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async getLatestOtpChallenge(input: { emailHash: string; purpose: string }): Promise<OtpChallenge | undefined> {
    try {
      const row = await this.client.findLatestOtpChallenge(input);

      return row ? toOtpChallenge(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async incrementOtpAttempts(challengeId: string): Promise<OtpChallenge | undefined> {
    try {
      const row = await this.client.incrementOtpAttempts(challengeId);

      return row ? toOtpChallenge(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async consumeOtpChallenge(challengeId: string, consumedAt = new Date()): Promise<OtpChallenge | undefined> {
    try {
      const row = await this.client.consumeOtpChallenge(challengeId, consumedAt);

      return row ? toOtpChallenge(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async revokeOtpChallenge(challengeId: string, revokedAt = new Date()): Promise<OtpChallenge | undefined> {
    try {
      const row = await this.client.revokeOtpChallenge(challengeId, revokedAt);

      return row ? toOtpChallenge(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async createClaimToken(input: CreateClaimTokenInput): Promise<ClaimToken> {
    try {
      return toClaimToken(await this.client.createClaimToken(input));
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async getClaimTokenByHash(tokenHash: string): Promise<ClaimToken | undefined> {
    try {
      const row = await this.client.findClaimTokenByHash(tokenHash);

      return row ? toClaimToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async acceptClaimToken(tokenHash: string, acceptedByEmailHash: string, acceptedAt = new Date()): Promise<ClaimToken | undefined> {
    try {
      const row = await this.client.acceptClaimToken(tokenHash, acceptedByEmailHash, acceptedAt);

      return row ? toClaimToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async revokeClaimToken(tokenHash: string, revokedAt = new Date()): Promise<ClaimToken | undefined> {
    try {
      const row = await this.client.revokeClaimToken(tokenHash, revokedAt);

      return row ? toClaimToken(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async createTeamInvitation(input: CreateTeamInvitationInput): Promise<TeamInvitation> {
    try {
      return toTeamInvitation(await this.client.createTeamInvitation(input));
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async getTeamInvitationByHash(tokenHash: string): Promise<TeamInvitation | undefined> {
    try {
      const row = await this.client.findTeamInvitationByHash(tokenHash);

      return row ? toTeamInvitation(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async acceptTeamInvitation(tokenHash: string, acceptedAt = new Date()): Promise<TeamInvitation | undefined> {
    try {
      const row = await this.client.acceptTeamInvitation(tokenHash, acceptedAt);

      return row ? toTeamInvitation(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }

  async revokeTeamInvitation(tokenHash: string, revokedAt = new Date()): Promise<TeamInvitation | undefined> {
    try {
      const row = await this.client.revokeTeamInvitation(tokenHash, revokedAt);

      return row ? toTeamInvitation(row) : undefined;
    } catch (error) {
      throw normalizeAccountFlowError(error);
    }
  }
}

function toPasswordResetToken(row: PasswordResetTokenPersistenceRow): PasswordResetToken {
  return {
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    status: normalizeAccountFlowStatus(row.status),
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.consumedAt ? { consumedAt: row.consumedAt.toISOString() } : {}),
    ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
  };
}

function toOtpChallenge(row: OtpChallengePersistenceRow): OtpChallenge {
  return {
    id: row.id,
    emailHash: row.emailHash,
    purpose: row.purpose,
    otpHash: row.otpHash,
    status: normalizeAccountFlowStatus(row.status),
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.consumedAt ? { consumedAt: row.consumedAt.toISOString() } : {}),
    ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
  };
}

function toClaimToken(row: ClaimTokenPersistenceRow): ClaimToken {
  return {
    id: row.id,
    tokenHash: row.tokenHash,
    tenantId: row.tenantId,
    companyId: row.companyId,
    companyName: row.companyName,
    status: normalizeClaimStatus(row.status),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.acceptedByEmailHash ? { acceptedByEmailHash: row.acceptedByEmailHash } : {}),
    ...(row.consumedAt ? { consumedAt: row.consumedAt.toISOString() } : {}),
    ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
  };
}

function toTeamInvitation(row: TeamInvitationPersistenceRow): TeamInvitation {
  return {
    id: row.id,
    tokenHash: row.tokenHash,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    invitedEmailHash: row.invitedEmailHash,
    invitedByUserId: row.invitedByUserId,
    role: row.role,
    status: normalizeTeamInvitationStatus(row.status),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.consumedAt ? { consumedAt: row.consumedAt.toISOString() } : {}),
    ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
  };
}

function normalizeAccountFlowStatus(status: string): PasswordResetToken['status'] {
  if (status === 'pending' || status === 'consumed' || status === 'revoked' || status === 'expired') {
    return status;
  }

  return 'revoked';
}

function normalizeClaimStatus(status: string): ClaimToken['status'] {
  if (status === 'pending' || status === 'accepted' || status === 'revoked' || status === 'expired') {
    return status;
  }

  return 'revoked';
}

function normalizeTeamInvitationStatus(status: string): TeamInvitation['status'] {
  if (status === 'pending' || status === 'accepted' || status === 'revoked' || status === 'expired') {
    return status;
  }

  return 'revoked';
}

/**
 * Converte uma falha do repositório em `AccountFlowsUnavailableError`
 * **preservando a causa real para diagnóstico interno**.
 *
 * Antes desta correção, a função devolvia um erro novo e sem `cause`, e o
 * incidente de 09/11 ficou invisível: o banco respondia `permission denied for
 * table users` (código 42501) e a API respondia `ACCOUNT_FLOWS_UNAVAILABLE`
 * genérico, sem dizer nada. O cliente via "erro interno"; o log não ajudava.
 *
 * Regras:
 * - se já for `AccountFlowsUnavailableError`, devolve como está;
 * - senão, embrulha mantendo `cause`, a mensagem original e o `code` do driver
 *   (quando existir). A camada HTTP sanitiza o erro 5xx antes de responder.
 */
function normalizeAccountFlowError(error: unknown): Error {
  if (error instanceof AccountFlowsUnavailableError) {
    return error;
  }

  const cause = error instanceof Error ? error : new Error(String(error));
  const causeCode = readErrorCode(error);
  const detail = cause.message.trim().replace(/\s+/g, ' ');
  const suffix = causeCode ? ` (código ${causeCode})` : '';

  return new AccountFlowsUnavailableError(
    `Account flow repository is unavailable: ${detail}${suffix}`,
    { cause, ...(causeCode ? { causeCode } : {}) },
  );
}

/** Extrai o `code` de erros do PostgreSQL/Drizzle sem assumir a forma do objeto. */
function readErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }

  const candidate = (error as { code?: unknown }).code;
  if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 16) {
    return candidate;
  }

  const cause = (error as { cause?: unknown }).cause;
  return cause === error ? undefined : readErrorCode(cause);
}
