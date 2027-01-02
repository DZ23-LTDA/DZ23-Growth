import { DrizzleUserPersistenceClient } from './user.database-client.js';
import { InMemoryUserRepository } from './in-memory-user.repository.js';
import {
  DrizzleUserRepository,
  UsersUnavailableError,
} from './user.persistence.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { InMemoryUserRepositoryData } from './in-memory-user.repository.js';
import type { UserRepository } from './user.repository.js';
import type { UserPersistenceClient } from './user.persistence.js';

export type UserHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'USERS_UNAVAILABLE';
};

export type UserRepositoryFactoryResult = {
  repository: UserRepository;
  health: UserHealthStatus;
};

export type UserRepositoryFactoryOptions = {
  persistenceClient?: UserPersistenceClient;
  fallbackData?: InMemoryUserRepositoryData;
  fallbackRepository?: UserRepository;
};

export class UserRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: UserRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<UserRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleUserRepository(
          this.options.persistenceClient ?? new DrizzleUserPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryUserRepository(this.options.fallbackData),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableUserRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'USERS_UNAVAILABLE'),
    };
  }

  async health(): Promise<UserHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'USERS_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: UserHealthStatus['status'],
    repository: UserHealthStatus['repository'],
    databaseStatus: UserHealthStatus['databaseStatus'],
    error?: UserHealthStatus['error'],
  ): UserHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableUserRepository implements UserRepository {
  async getUserById(): Promise<never> {
    throw new UsersUnavailableError();
  }

  async getUsersByIds(): Promise<never> {
    throw new UsersUnavailableError();
  }

  async getUserByEmail(): Promise<never> {
    throw new UsersUnavailableError();
  }

  async createUser(): Promise<never> {
    throw new UsersUnavailableError();
  }

  async updateUserStatus(): Promise<never> {
    throw new UsersUnavailableError();
  }

  async updateUserProfile(): Promise<never> {
    throw new UsersUnavailableError();
  }
}
