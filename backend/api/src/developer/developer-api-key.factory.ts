import { DrizzleDeveloperApiKeyRepository } from './drizzle-developer-api-key.repository.js';
import { InMemoryDeveloperApiKeyRepository } from './in-memory-developer-api-key.repository.js';

import type { ConfigService } from '../config/config.service.js';
import type { DatabaseService } from '../database/index.js';
import type { DeveloperApiKeyRepository } from './developer-api-key.repository.js';

export class DeveloperApiKeyRepositoryFactory {
  private fallback?: InMemoryDeveloperApiKeyRepository;

  constructor(private readonly config: ConfigService, private readonly database: DatabaseService) {}

  async create(): Promise<DeveloperApiKeyRepository> {
    try {
      if ((await this.database.health()).status === 'connected') return new DrizzleDeveloperApiKeyRepository(this.database);
    } catch {
      // Repository selection fails closed in production and uses the test/dev fallback below.
    }
    if (this.config.get('NODE_ENV') === 'production') throw new Error('DEVELOPER_API_KEY_REPOSITORY_UNAVAILABLE');
    this.fallback ??= new InMemoryDeveloperApiKeyRepository();
    return this.fallback;
  }
}
