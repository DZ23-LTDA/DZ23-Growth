import { randomUUID } from 'node:crypto';

import type { LoginAttempt } from './login.types.js';

export type AuthAttemptRecordInput = Omit<LoginAttempt, 'id' | 'attemptedAt'> & {
  attemptedAt?: string;
  tenantId?: string;
  userId?: string;
  ip?: string;
  userAgent?: string;
};

export interface AuthAttemptRepository {
  recordAttempt(input: AuthAttemptRecordInput): Promise<LoginAttempt>;
  countRecentFailures(input: { email: string; since: Date }): Promise<number>;
  markSuccess(input: { email: string }): Promise<void>;
}

export class InMemoryAuthAttemptRepository implements AuthAttemptRepository {
  private readonly attempts: LoginAttempt[] = [];

  async recordAttempt(input: AuthAttemptRecordInput): Promise<LoginAttempt> {
    const attempt: LoginAttempt = {
      id: randomUUID(),
      attemptedAt: input.attemptedAt ?? new Date().toISOString(),
      email: input.email,
      status: input.status,
      reason: input.reason,
      passwordProvided: input.passwordProvided,
      ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
      ...(input.companySlug ? { companySlug: input.companySlug } : {}),
    };

    this.attempts.push(attempt);

    return attempt;
  }

  async countRecentFailures(input: { email: string; since: Date }): Promise<number> {
    return this.attempts.filter((attempt) => (
      attempt.email === input.email
      && (attempt.status === 'failed' || attempt.status === 'denied')
      && new Date(attempt.attemptedAt) >= input.since
    )).length;
  }

  async markSuccess(input: { email: string }): Promise<void> {
    await this.recordAttempt({
      email: input.email,
      status: 'success',
      reason: 'LOGIN_SUCCESS',
      passwordProvided: true,
    });
  }

  list(): LoginAttempt[] {
    return [...this.attempts];
  }
}
