import { DrizzleAgentExecutionRepository } from './drizzle-agent-execution.repository.js';
import { AgentExecutionError } from './agent-execution.errors.js';
import { InMemoryAgentExecutionRepository } from './in-memory-agent-execution.repository.js';

import type { ConfigService } from '../config/config.service.js';
import type { DatabaseService } from '../database/index.js';
import type { AgentExecutionRepository } from './agent-execution.types.js';

export class AgentExecutionRepositoryFactory {
  private fallback?: InMemoryAgentExecutionRepository;

  constructor(private readonly config: ConfigService, private readonly database: DatabaseService) {}

  async create(): Promise<AgentExecutionRepository> {
    try {
      if ((await this.database.health()).status === 'connected') {
        return new DrizzleAgentExecutionRepository(this.database);
      }
    } catch {
      // Selection is fail-closed in production; tests and development use an isolated in-memory repository.
    }
    if (this.config.get('NODE_ENV') === 'production') {
      return new UnavailableAgentExecutionRepository();
    }
    this.fallback ??= new InMemoryAgentExecutionRepository();
    return this.fallback;
  }
}

class UnavailableAgentExecutionRepository implements AgentExecutionRepository {
  async findAgent(): Promise<never> {
    throw unavailable();
  }

  async recordExecution(): Promise<never> {
    throw unavailable();
  }
}

function unavailable(): AgentExecutionError {
  return new AgentExecutionError(
    'AGENT_EXECUTION_REPOSITORY_UNAVAILABLE',
    'Agent execution audit storage is unavailable.',
    503,
  );
}
