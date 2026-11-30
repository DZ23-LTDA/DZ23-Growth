import { DrizzleSofiaForgetAuditPersistenceClient } from './sofia-forget-audit.database-client.js';
import { InMemorySofiaForgetAuditRepository } from './sofia-forget.audit.js';
import { DrizzleSofiaForgetAuditRepository } from './sofia-forget-audit.persistence.js';

import type { ConfigService } from '../../../config/config.service.js';
import type { DatabaseService } from '../../../database/index.js';
import type {
  SofiaForgetAuditPersistenceClient,
} from './sofia-forget-audit.persistence.js';
import type {
  SofiaForgetAuditRepository,
} from './sofia-forget.types.js';

export type SofiaForgetAuditHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'SOFIA_FORGET_AUDIT_UNAVAILABLE';
};

export type SofiaForgetAuditRepositoryFactoryResult = {
  repository: SofiaForgetAuditRepository;
  health: SofiaForgetAuditHealthStatus;
};

export type SofiaForgetAuditRepositoryFactoryOptions = {
  persistenceClient?: SofiaForgetAuditPersistenceClient;
  fallbackRepository?: SofiaForgetAuditRepository;
};

export class SofiaForgetAuditRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: SofiaForgetAuditRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<SofiaForgetAuditRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleSofiaForgetAuditRepository(
          this.options.persistenceClient ?? new DrizzleSofiaForgetAuditPersistenceClient(this.database),
        ),
        health: this.health('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemorySofiaForgetAuditRepository(),
        health: this.health('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableSofiaForgetAuditRepository(),
      health: this.health(
        'unavailable',
        'unavailable',
        databaseStatus,
        'SOFIA_FORGET_AUDIT_UNAVAILABLE',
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
    status: SofiaForgetAuditHealthStatus['status'],
    repository: SofiaForgetAuditHealthStatus['repository'],
    databaseStatus: SofiaForgetAuditHealthStatus['databaseStatus'],
    error?: SofiaForgetAuditHealthStatus['error'],
  ): SofiaForgetAuditHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableSofiaForgetAuditRepository implements SofiaForgetAuditRepository {
  async record(): Promise<void> {
    throw new SofiaForgetAuditRepositoryUnavailableError();
  }

  async listByTenant(): Promise<never> {
    throw new SofiaForgetAuditRepositoryUnavailableError();
  }

  async listByTarget(): Promise<never> {
    throw new SofiaForgetAuditRepositoryUnavailableError();
  }

  async listByStatus(): Promise<never> {
    throw new SofiaForgetAuditRepositoryUnavailableError();
  }
}

export class SofiaForgetAuditRepositoryUnavailableError extends Error {
  readonly code = 'SOFIA_FORGET_AUDIT_UNAVAILABLE';

  constructor(message = 'Sofia forget audit repository is unavailable.') {
    super(message);
    this.name = 'SofiaForgetAuditRepositoryUnavailableError';
  }
}
