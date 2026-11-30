import { DrizzleAiMemoryAuditPersistenceClient } from './ai-memory-audit.database-client.js';
import { InMemoryAiMemoryAuditRepository } from './in-memory-ai-memory-audit.repository.js';
import { DrizzleAiMemoryAuditRepository } from './ai-memory-audit.persistence.js';

import type { ConfigService } from '../../../config/config.service.js';
import type { DatabaseService } from '../../../database/index.js';
import type { AiMemoryAuditRepository } from './ai-memory-audit.types.js';
import type { AiMemoryAuditPersistenceClient } from './ai-memory-audit.persistence.js';

export type AiMemoryAuditHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'AI_MEMORY_AUDIT_UNAVAILABLE';
};

export type AiMemoryAuditRepositoryFactoryResult = {
  repository: AiMemoryAuditRepository;
  health: AiMemoryAuditHealthStatus;
};

export type AiMemoryAuditRepositoryFactoryOptions = {
  persistenceClient?: AiMemoryAuditPersistenceClient;
  fallbackRepository?: AiMemoryAuditRepository;
};

export class AiMemoryAuditRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: AiMemoryAuditRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<AiMemoryAuditRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleAiMemoryAuditRepository(
          this.options.persistenceClient ?? new DrizzleAiMemoryAuditPersistenceClient(this.database),
        ),
        health: this.health('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryAiMemoryAuditRepository(),
        health: this.health('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableAiMemoryAuditRepository(),
      health: this.health('unavailable', 'unavailable', databaseStatus, 'AI_MEMORY_AUDIT_UNAVAILABLE'),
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
    status: AiMemoryAuditHealthStatus['status'],
    repository: AiMemoryAuditHealthStatus['repository'],
    databaseStatus: AiMemoryAuditHealthStatus['databaseStatus'],
    error?: AiMemoryAuditHealthStatus['error'],
  ): AiMemoryAuditHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableAiMemoryAuditRepository implements AiMemoryAuditRepository {
  async record(): Promise<void> {
    throw new AiMemoryAuditRepositoryUnavailableError();
  }

  async listByTenant(): Promise<never> {
    throw new AiMemoryAuditRepositoryUnavailableError();
  }

  async listByMemoryDocumentId(): Promise<never> {
    throw new AiMemoryAuditRepositoryUnavailableError();
  }

  async listBySourceObjectKey(): Promise<never> {
    throw new AiMemoryAuditRepositoryUnavailableError();
  }
}

export class AiMemoryAuditRepositoryUnavailableError extends Error {
  readonly code = 'AI_MEMORY_AUDIT_UNAVAILABLE';

  constructor(message = 'AI memory audit repository is unavailable.') {
    super(message);
    this.name = 'AiMemoryAuditRepositoryUnavailableError';
  }
}
