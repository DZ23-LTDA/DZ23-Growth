import { DrizzleAuthSessionAuditPersistenceClient } from './auth-session-audit.database-client.js';
import { InMemoryAuthSessionAuditRepository } from './in-memory-auth-session-audit.repository.js';
import {
  AuthSessionAuditUnavailableError,
  DrizzleAuthSessionAuditRepository,
} from './auth-session-audit.persistence.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { AuthSessionAuditPersistenceClient } from './auth-session-audit.persistence.js';
import type { AuthSessionAuditRepository } from './auth-session-audit.types.js';

export type AuthSessionAuditHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'AUTH_SESSION_AUDIT_UNAVAILABLE';
};

export type AuthSessionAuditRepositoryFactoryResult = {
  repository: AuthSessionAuditRepository;
  health: AuthSessionAuditHealthStatus;
};

export type AuthSessionAuditRepositoryFactoryOptions = {
  persistenceClient?: AuthSessionAuditPersistenceClient;
  fallbackRepository?: AuthSessionAuditRepository;
};

export class AuthSessionAuditRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: AuthSessionAuditRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<AuthSessionAuditRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleAuthSessionAuditRepository(
          this.options.persistenceClient ?? new DrizzleAuthSessionAuditPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryAuthSessionAuditRepository(),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableAuthSessionAuditRepository(),
      health: this.buildHealth(
        'unavailable',
        'unavailable',
        databaseStatus,
        'AUTH_SESSION_AUDIT_UNAVAILABLE',
      ),
    };
  }

  async health(): Promise<AuthSessionAuditHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'AUTH_SESSION_AUDIT_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: AuthSessionAuditHealthStatus['status'],
    repository: AuthSessionAuditHealthStatus['repository'],
    databaseStatus: AuthSessionAuditHealthStatus['databaseStatus'],
    error?: AuthSessionAuditHealthStatus['error'],
  ): AuthSessionAuditHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableAuthSessionAuditRepository implements AuthSessionAuditRepository {
  async record(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }

  async listBySession(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }

  async listByUser(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }

  async listByTenant(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }

  async listEvents(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }

  async listCriticalEvents(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }

  async deleteEvents(): Promise<never> {
    throw new AuthSessionAuditUnavailableError();
  }
}
