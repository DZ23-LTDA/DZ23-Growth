import type {
  AuthAttemptRecordInput,
  AuthAttemptRepository,
} from '../login/auth-attempt.repository.js';
import type { LoginAttempt } from '../login/index.js';
import type {
  AuthAttemptHealthStatus,
  AuthAttemptRepositoryFactory,
} from './auth-attempt.factory.js';

export class AuthAttemptsService implements AuthAttemptRepository {
  private resolvedRepository?: AuthAttemptRepository;

  constructor(private readonly source: AuthAttemptRepository | AuthAttemptRepositoryFactory) {}

  async recordAttempt(input: AuthAttemptRecordInput): Promise<LoginAttempt> {
    return (await this.repository()).recordAttempt(input);
  }

  async countRecentFailures(input: { email: string; since: Date }): Promise<number> {
    return (await this.repository()).countRecentFailures(input);
  }

  async markSuccess(input: { email: string }): Promise<void> {
    return (await this.repository()).markSuccess(input);
  }

  async health(): Promise<AuthAttemptHealthStatus> {
    if ('health' in this.source) {
      return this.source.health();
    }

    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private async repository(): Promise<AuthAttemptRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      this.resolvedRepository = (await this.source.create()).repository;

      return this.resolvedRepository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }
}
