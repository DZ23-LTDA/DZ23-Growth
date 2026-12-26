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
      // Só a leitura que deu certo fica guardada: com o banco de volta, a próxima chamada pergunta de novo (como em sessions.service.ts).
      const created = await this.source.create();
      if (created.health.status !== 'unavailable') this.resolvedRepository = created.repository;

      return created.repository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }
}
