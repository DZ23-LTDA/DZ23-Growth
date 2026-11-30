import { DrizzleAccountFlowPersistenceClient } from './account-flow.database-client.js';
import {
  AccountFlowsUnavailableError,
  DrizzleAccountFlowRepository,
} from './account-flow.persistence.js';
import { InMemoryAccountFlowRepository } from './in-memory-account-flow.repository.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { AccountFlowPersistenceClient } from './account-flow.persistence.js';
import type { AccountFlowRepository } from './account-flow.types.js';
import type { InMemoryAccountFlowRepositoryData } from './in-memory-account-flow.repository.js';

export type AccountFlowHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'ACCOUNT_FLOWS_UNAVAILABLE';
};

export type AccountFlowRepositoryFactoryResult = {
  repository: AccountFlowRepository;
  health: AccountFlowHealthStatus;
};

export type AccountFlowRepositoryFactoryOptions = {
  persistenceClient?: AccountFlowPersistenceClient;
  fallbackData?: InMemoryAccountFlowRepositoryData;
  fallbackRepository?: AccountFlowRepository;
};

export class AccountFlowRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: AccountFlowRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<AccountFlowRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleAccountFlowRepository(
          this.options.persistenceClient ?? new DrizzleAccountFlowPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository
          ?? new InMemoryAccountFlowRepository(this.options.fallbackData),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableAccountFlowRepository(),
      health: this.buildHealth(
        'unavailable',
        'unavailable',
        databaseStatus,
        'ACCOUNT_FLOWS_UNAVAILABLE',
      ),
    };
  }

  async health(): Promise<AccountFlowHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth(
      'unavailable',
      'unavailable',
      databaseStatus,
      'ACCOUNT_FLOWS_UNAVAILABLE',
    );
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: AccountFlowHealthStatus['status'],
    repository: AccountFlowHealthStatus['repository'],
    databaseStatus: AccountFlowHealthStatus['databaseStatus'],
    error?: AccountFlowHealthStatus['error'],
  ): AccountFlowHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableAccountFlowRepository implements AccountFlowRepository {
  async createPasswordResetToken(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async revokePendingPasswordResetTokensForUser(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async getPasswordResetTokenByHash(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async incrementPasswordResetAttempts(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async consumePasswordResetToken(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async revokePasswordResetToken(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async createOtpChallenge(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async getLatestOtpChallenge(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async incrementOtpAttempts(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async consumeOtpChallenge(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async revokeOtpChallenge(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async createClaimToken(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async getClaimTokenByHash(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async acceptClaimToken(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async revokeClaimToken(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async createTeamInvitation(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async getTeamInvitationByHash(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async acceptTeamInvitation(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }

  async revokeTeamInvitation(): Promise<never> {
    throw new AccountFlowsUnavailableError();
  }
}
