import { DrizzleCredentialPersistenceClient } from './credential.database-client.js';
import { InMemoryCredentialRepository } from './in-memory-credential.repository.js';
import {
  CredentialsUnavailableError,
  DrizzleCredentialRepository,
} from './credential.persistence.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { InMemoryCredentialRepositoryData } from './in-memory-credential.repository.js';
import type { CredentialRepository } from './credential.types.js';
import type { CredentialPersistenceClient } from './credential.persistence.js';

export type CredentialHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'CREDENTIALS_UNAVAILABLE';
};

export type CredentialRepositoryFactoryResult = {
  repository: CredentialRepository;
  health: CredentialHealthStatus;
};

export type CredentialRepositoryFactoryOptions = {
  persistenceClient?: CredentialPersistenceClient;
  fallbackData?: InMemoryCredentialRepositoryData;
  fallbackRepository?: CredentialRepository;
};

export class CredentialRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: CredentialRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<CredentialRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleCredentialRepository(
          this.options.persistenceClient ?? new DrizzleCredentialPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryCredentialRepository(this.options.fallbackData),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableCredentialRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'CREDENTIALS_UNAVAILABLE'),
    };
  }

  async health(): Promise<CredentialHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'CREDENTIALS_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: CredentialHealthStatus['status'],
    repository: CredentialHealthStatus['repository'],
    databaseStatus: CredentialHealthStatus['databaseStatus'],
    error?: CredentialHealthStatus['error'],
  ): CredentialHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableCredentialRepository implements CredentialRepository {
  async getByUserId(): Promise<never> {
    throw new CredentialsUnavailableError();
  }

  async savePasswordHash(): Promise<never> {
    throw new CredentialsUnavailableError();
  }

  async createPasswordHash(): Promise<never> {
    throw new CredentialsUnavailableError();
  }

  async retirePassword(): Promise<never> {
    throw new CredentialsUnavailableError();
  }

  async markVerified(): Promise<never> {
    throw new CredentialsUnavailableError();
  }

  async rotatePasswordHash(): Promise<never> {
    throw new CredentialsUnavailableError();
  }
}
