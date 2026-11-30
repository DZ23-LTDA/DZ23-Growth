import type { DatabaseClient } from '../connection/client.js';

export abstract class BaseRepository {
  protected constructor(protected readonly db: DatabaseClient) {}
}
