import { DrizzleSessionPersistenceClient } from './session.database-client.js';
import { InMemorySessionRepository } from './in-memory-session.repository.js';
import {
  DrizzleSessionRepository,
  SessionsUnavailableError,
} from './session.persistence.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { SessionRepository } from './session.types.js';
import type { SessionPersistenceClient } from './session.persistence.js';

export type SessionHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'SESSIONS_UNAVAILABLE';
};

export type SessionRepositoryFactoryResult = {
  repository: SessionRepository;
  health: SessionHealthStatus;
};

export type SessionRepositoryFactoryOptions = {
  persistenceClient?: SessionPersistenceClient;
  fallbackRepository?: SessionRepository;
};

export class SessionRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: SessionRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<SessionRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleSessionRepository(
          this.options.persistenceClient ?? new DrizzleSessionPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemorySessionRepository(),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableSessionRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'SESSIONS_UNAVAILABLE'),
    };
  }

  async health(): Promise<SessionHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'SESSIONS_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: SessionHealthStatus['status'],
    repository: SessionHealthStatus['repository'],
    databaseStatus: SessionHealthStatus['databaseStatus'],
    error?: SessionHealthStatus['error'],
  ): SessionHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableSessionRepository implements SessionRepository {
  async createSession(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async getSessionById(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async getRefreshTokenHash(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async getPreviousRefreshTokenHash(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async revokeSession(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async updateSessionMetadata(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async markRefreshRotated(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async listActiveSessionsByUser(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async switchSession(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async listSessions(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async markSessionExpired(): Promise<never> {
    throw new SessionsUnavailableError();
  }

  async deleteSessions(): Promise<never> {
    throw new SessionsUnavailableError();
  }
}
