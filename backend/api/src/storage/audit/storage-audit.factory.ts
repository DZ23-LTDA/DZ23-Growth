import { DrizzleStorageAuditPersistenceClient } from './storage-audit.database-client.js';
import { InMemoryStorageAuditRepository } from './in-memory-storage-audit.repository.js';
import { DrizzleStorageAuditRepository } from './storage-audit.persistence.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { StorageAuditRepository } from './storage-audit.types.js';
import type { StorageAuditPersistenceClient } from './storage-audit.persistence.js';

export type StorageAuditHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'STORAGE_AUDIT_UNAVAILABLE';
};

export type StorageAuditRepositoryFactoryResult = {
  repository: StorageAuditRepository;
  health: StorageAuditHealthStatus;
};

export type StorageAuditRepositoryFactoryOptions = {
  persistenceClient?: StorageAuditPersistenceClient;
  fallbackRepository?: StorageAuditRepository;
};

export class StorageAuditUnavailableError extends Error {
  readonly code = 'STORAGE_AUDIT_UNAVAILABLE';

  constructor(message = 'Storage audit repository is unavailable.') {
    super(message);
    this.name = 'StorageAuditUnavailableError';
  }
}

export class StorageAuditRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: StorageAuditRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<StorageAuditRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleStorageAuditRepository(
          this.options.persistenceClient ?? new DrizzleStorageAuditPersistenceClient(this.database),
        ),
        health: this.health('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryStorageAuditRepository(),
        health: this.health('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableStorageAuditRepository(),
      health: this.health('unavailable', 'unavailable', databaseStatus, 'STORAGE_AUDIT_UNAVAILABLE'),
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
    status: StorageAuditHealthStatus['status'],
    repository: StorageAuditHealthStatus['repository'],
    databaseStatus: StorageAuditHealthStatus['databaseStatus'],
    error?: StorageAuditHealthStatus['error'],
  ): StorageAuditHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableStorageAuditRepository implements StorageAuditRepository {
  async record(): Promise<void> {
    throw new StorageAuditUnavailableError();
  }

  async listByObjectKey(): Promise<never> {
    throw new StorageAuditUnavailableError();
  }

  async listByTenant(): Promise<never> {
    throw new StorageAuditUnavailableError();
  }
}
