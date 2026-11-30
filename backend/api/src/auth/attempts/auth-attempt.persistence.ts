import { normalizeUserEmail } from '../../users/index.js';
import { hashAuthAttemptValue } from './auth-attempt-hash.js';

import type {
  AuthAttemptRecordInput,
  AuthAttemptRepository,
} from '../login/auth-attempt.repository.js';
import type { LoginAttempt, LoginAttemptReason, LoginAttemptStatus } from '../login/index.js';

export type AuthAttemptPersistenceRecordInput = {
  emailHash: string;
  tenantId?: string;
  userId?: string;
  ipHash?: string;
  userAgentHash?: string;
  status: LoginAttemptStatus;
  reasonCode?: LoginAttemptReason;
  createdAt?: Date;
};

export type AuthAttemptPersistenceRow = {
  id: string;
  emailHash: string;
  tenantId?: string | null;
  userId?: string | null;
  ipHash?: string | null;
  userAgentHash?: string | null;
  status: string;
  reasonCode?: string | null;
  createdAt: Date;
};

export interface AuthAttemptPersistenceClient {
  insertAttempt(input: AuthAttemptPersistenceRecordInput): Promise<AuthAttemptPersistenceRow>;
  countRecentFailures(input: { emailHash: string; since: Date }): Promise<number>;
  markSuccess(input: { emailHash: string; createdAt?: Date }): Promise<void>;
}

export class AuthAttemptsUnavailableError extends Error {
  readonly code = 'AUTH_ATTEMPTS_UNAVAILABLE';

  constructor(message = 'Auth attempts repository is unavailable.') {
    super(message);
    this.name = 'AuthAttemptsUnavailableError';
  }
}

export class DrizzleAuthAttemptRepository implements AuthAttemptRepository {
  constructor(private readonly client: AuthAttemptPersistenceClient) {}

  async recordAttempt(input: AuthAttemptRecordInput): Promise<LoginAttempt> {
    try {
      const normalizedEmail = normalizeUserEmail(input.email);
      const row = await this.client.insertAttempt({
        emailHash: hashAuthAttemptValue(normalizedEmail),
        ...(input.tenantId ? { tenantId: input.tenantId } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.ip ? { ipHash: hashAuthAttemptValue(input.ip) } : {}),
        ...(input.userAgent ? { userAgentHash: hashAuthAttemptValue(input.userAgent) } : {}),
        status: input.status,
        reasonCode: input.reason,
        ...(input.attemptedAt ? { createdAt: new Date(input.attemptedAt) } : {}),
      });

      return {
        id: row.id,
        email: normalizedEmail,
        status: input.status,
        reason: input.reason,
        passwordProvided: input.passwordProvided,
        attemptedAt: row.createdAt.toISOString(),
        ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
        ...(input.companySlug ? { companySlug: input.companySlug } : {}),
      };
    } catch (error) {
      throw normalizeAuthAttemptError(error);
    }
  }

  async countRecentFailures(input: { email: string; since: Date }): Promise<number> {
    try {
      return await this.client.countRecentFailures({
        emailHash: hashAuthAttemptValue(normalizeUserEmail(input.email)),
        since: input.since,
      });
    } catch (error) {
      throw normalizeAuthAttemptError(error);
    }
  }

  async markSuccess(input: { email: string }): Promise<void> {
    try {
      await this.client.markSuccess({
        emailHash: hashAuthAttemptValue(normalizeUserEmail(input.email)),
      });
    } catch (error) {
      throw normalizeAuthAttemptError(error);
    }
  }
}

function normalizeAuthAttemptError(error: unknown): Error {
  if (error instanceof AuthAttemptsUnavailableError) {
    return error;
  }

  return new AuthAttemptsUnavailableError();
}
