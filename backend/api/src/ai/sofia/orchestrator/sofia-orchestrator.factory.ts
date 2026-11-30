import { DrizzleSofiaOrchestratorRepository, UnavailableSofiaOrchestratorRepository } from './sofia-orchestrator.database-client.js';
import { InMemorySofiaOrchestratorRepository } from './in-memory-sofia-orchestrator.repository.js';

import type { ConfigService } from '../../../config/config.service.js';
import type { DatabaseService } from '../../../database/index.js';
import type { InMemorySofiaOrchestratorData } from './in-memory-sofia-orchestrator.repository.js';
import type { SofiaOrchestratorHealth, SofiaOrchestratorRepository } from './sofia-orchestrator.types.js';

export type SofiaOrchestratorRepositoryFactoryOptions = {
  fallbackData?: InMemorySofiaOrchestratorData;
  fallbackRepository?: SofiaOrchestratorRepository;
};

export class SofiaOrchestratorRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: SofiaOrchestratorRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<SofiaOrchestratorRepository> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return new DrizzleSofiaOrchestratorRepository(this.database);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.options.fallbackRepository ?? new InMemorySofiaOrchestratorRepository(this.options.fallbackData);
    }

    return new UnavailableSofiaOrchestratorRepository();
  }

  async health(): Promise<SofiaOrchestratorHealth> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'SOFIA_ORCHESTRATOR_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: SofiaOrchestratorHealth['status'],
    repository: SofiaOrchestratorHealth['repository'],
    databaseStatus: SofiaOrchestratorHealth['databaseStatus'],
    error?: SofiaOrchestratorHealth['error'],
  ): SofiaOrchestratorHealth {
    return {
      status,
      repository,
      databaseStatus,
      cacheTtlSeconds: 60,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}
