import { DrizzleAuthAttemptPersistenceClient } from './auth-attempt.database-client.js';
import {
  AuthAttemptsUnavailableError,
  DrizzleAuthAttemptRepository,
} from './auth-attempt.persistence.js';
import { InMemoryAuthAttemptRepository } from '../login/auth-attempt.repository.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { AuthAttemptRepository } from '../login/auth-attempt.repository.js';
import type { AuthAttemptPersistenceClient } from './auth-attempt.persistence.js';

export type AuthAttemptHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'AUTH_ATTEMPTS_UNAVAILABLE';
};

export type AuthAttemptRepositoryFactoryResult = {
  repository: AuthAttemptRepository;
  health: AuthAttemptHealthStatus;
};

export type AuthAttemptRepositoryFactoryOptions = {
  persistenceClient?: AuthAttemptPersistenceClient;
  fallbackRepository?: AuthAttemptRepository;
};

export class AuthAttemptRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: AuthAttemptRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<AuthAttemptRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleAuthAttemptRepository(
          this.options.persistenceClient ?? new DrizzleAuthAttemptPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryAuthAttemptRepository(),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableAuthAttemptRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'AUTH_ATTEMPTS_UNAVAILABLE'),
    };
  }

  async health(): Promise<AuthAttemptHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'AUTH_ATTEMPTS_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: AuthAttemptHealthStatus['status'],
    repository: AuthAttemptHealthStatus['repository'],
    databaseStatus: AuthAttemptHealthStatus['databaseStatus'],
    error?: AuthAttemptHealthStatus['error'],
  ): AuthAttemptHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableAuthAttemptRepository implements AuthAttemptRepository {
  async recordAttempt(): Promise<never> {
    throw new AuthAttemptsUnavailableError();
  }

  async countRecentFailures(): Promise<never> {
    throw new AuthAttemptsUnavailableError();
  }

  async markSuccess(): Promise<never> {
    throw new AuthAttemptsUnavailableError();
  }
}
