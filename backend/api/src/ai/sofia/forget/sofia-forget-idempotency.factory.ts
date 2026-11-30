import { InMemorySofiaForgetIdempotencyRepository } from './idempotency/index.js';
import { DrizzleSofiaForgetIdempotencyPersistenceClient } from './sofia-forget-idempotency.database-client.js';
import { DrizzleSofiaForgetIdempotencyRepository } from './sofia-forget-idempotency.persistence.js';

import type { ConfigService } from '../../../config/config.service.js';
import type { DatabaseService } from '../../../database/index.js';
import type { SofiaForgetIdempotencyRepository } from './idempotency/index.js';
import type { SofiaForgetIdempotencyPersistenceClient } from './sofia-forget-idempotency.persistence.js';

export type SofiaForgetIdempotencyHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'SOFIA_FORGET_IDEMPOTENCY_UNAVAILABLE';
};

export type SofiaForgetIdempotencyRepositoryFactoryResult = {
  repository: SofiaForgetIdempotencyRepository;
  health: SofiaForgetIdempotencyHealthStatus;
};

export type SofiaForgetIdempotencyRepositoryFactoryOptions = {
  persistenceClient?: SofiaForgetIdempotencyPersistenceClient;
  fallbackRepository?: SofiaForgetIdempotencyRepository;
};

export class SofiaForgetIdempotencyRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: SofiaForgetIdempotencyRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<SofiaForgetIdempotencyRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleSofiaForgetIdempotencyRepository(
          this.options.persistenceClient ?? new DrizzleSofiaForgetIdempotencyPersistenceClient(this.database),
        ),
        health: this.health('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemorySofiaForgetIdempotencyRepository(),
        health: this.health('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableSofiaForgetIdempotencyRepository(),
      health: this.health(
        'unavailable',
        'unavailable',
        databaseStatus,
        'SOFIA_FORGET_IDEMPOTENCY_UNAVAILABLE',
      ),
    };
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private health(
    status: SofiaForgetIdempotencyHealthStatus['status'],
    repository: SofiaForgetIdempotencyHealthStatus['repository'],
    databaseStatus: SofiaForgetIdempotencyHealthStatus['databaseStatus'],
    error?: SofiaForgetIdempotencyHealthStatus['error'],
  ): SofiaForgetIdempotencyHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableSofiaForgetIdempotencyRepository implements SofiaForgetIdempotencyRepository {
  async get(): Promise<never> {
    throw new SofiaForgetIdempotencyRepositoryUnavailableError();
  }

  async save(): Promise<never> {
    throw new SofiaForgetIdempotencyRepositoryUnavailableError();
  }

  async exists(): Promise<never> {
    throw new SofiaForgetIdempotencyRepositoryUnavailableError();
  }

  async deleteExpired(): Promise<never> {
    throw new SofiaForgetIdempotencyRepositoryUnavailableError();
  }
}

export class SofiaForgetIdempotencyRepositoryUnavailableError extends Error {
  readonly code = 'SOFIA_FORGET_IDEMPOTENCY_UNAVAILABLE';

  constructor(message = 'Sofia forget idempotency repository is unavailable.') {
    super(message);
    this.name = 'SofiaForgetIdempotencyRepositoryUnavailableError';
  }
}
