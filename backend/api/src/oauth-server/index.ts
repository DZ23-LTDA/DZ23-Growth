import { InMemoryOAuthRepository } from './in-memory-oauth.repository.js';
import { PostgresOAuthRepository } from './oauth.repository.js';

import type { ConfigService } from '../config/config.service.js';
import type { DatabaseService } from '../database/index.js';
import type { OAuthRepository } from './oauth.repository.js';

export { ClientMetadataResolver } from './client-metadata.js';
export { InMemoryOAuthRepository } from './in-memory-oauth.repository.js';
export { PostgresOAuthRepository } from './oauth.repository.js';
export { OAuthService } from './oauth.service.js';
export { OAuthError } from './types.js';
export type { OAuthAuthorizationParams, OAuthAuthorizationRequest, OAuthResource, OAuthServiceOptions } from './oauth.service.js';
export type { OAuthGrantSummary, OAuthRepository } from './oauth.repository.js';
export type { OAuthErrorCode, OAuthIntrospection, OAuthScope, OAuthTokenResponse } from './types.js';

/** Postgres; em memória só fora de produção e sem banco. */
export async function createOAuthRepository(config: Pick<ConfigService, 'get'>, database: DatabaseService): Promise<OAuthRepository> {
  try {
    if ((await database.health()).status === 'connected') return new PostgresOAuthRepository(database);
  } catch {
    // Em produção a falta do banco vira erro logo abaixo.
  }
  if (config.get('NODE_ENV') === 'production') throw new Error('OAUTH_REPOSITORY_UNAVAILABLE');
  return new InMemoryOAuthRepository();
}
