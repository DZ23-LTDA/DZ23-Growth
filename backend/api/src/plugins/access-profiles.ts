import { DatabaseAccessProfileStore } from '../access-control/access-profile.store.js';
import { DatabaseAccessRepository } from '../access-control/access.repository.js';
import { accountChangesFor } from '../auth/account-changes/account-change.runtime.js';
import { AccessService } from '../access-control/access.service.js';
import {
  handleAssignMemberProfile,
  handleCreateAccessProfile,
  handleDeleteAccessProfile,
  handleListAccessProfiles,
  handleUpdateAccessProfile,
} from '../routes/access-profiles/access-profiles.handlers.js';

import type { FastifyInstance } from 'fastify';
import type { AccessRepository } from '../access-control/access.repository.js';
import type { AccessProfileStore } from '../access-control/access-profile.store.js';
import type { ConfigService } from '../config/config.service.js';
import type { AccessProfileRouteDependencies } from '../routes/access-profiles/access-profiles.handlers.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** F1-C3: acesso efetivo do usuário na empresa da sessão (perfis de acesso). */
    access: AccessService;
  }
}

/**
 * F1-C3: registra `app.access`. Junção: `app.ts` chama antes das rotas de registros e da auditoria.
 * Fora de produção, sem banco, vale o perfil pronto do papel (como o membership em memória).
 */
export async function registerAccessControl(app: FastifyInstance, dependencies: { repository?: AccessRepository } = {}): Promise<void> {
  if (app.hasDecorator('access')) return;
  const repository = dependencies.repository ?? new DatabaseAccessRepository(app.database, {
    fallbackWhenDisconnected: app.config.get('NODE_ENV') !== 'production',
  });
  app.decorate('access', new AccessService(repository));
}

/**
 * F1-C4: gestão de perfis (exigem `users.edit`). Junção: `app.ts` chama depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.auditTrail`).
 */
export async function registerAccessProfileRoutes(
  app: FastifyInstance,
  config: ConfigService,
  dependencies: { store?: AccessProfileStore } & Partial<Pick<AccessProfileRouteDependencies, 'audit' | 'storeIn' | 'accounts'>> = {},
): Promise<void> {
  const store = dependencies.store ?? new DatabaseAccessProfileStore(app.database);
  const routeDependencies: AccessProfileRouteDependencies = {
    store,
    storeIn: dependencies.storeIn ?? ((database) => (database ? new DatabaseAccessProfileStore(database) : store)),
    accounts: dependencies.accounts ?? (() => accountChangesFor(app)),
    audit: dependencies.audit ?? app.auditTrail,
  };
  const writeConfig = {
    rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 30), timeWindow: config.get('RATE_LIMIT_WINDOW') },
  };
  const security = [{ bearerAuth: [] }];

  app.get('/api/access/profiles', {
    schema: { tags: ['Access'], summary: 'Lista os perfis de acesso da empresa (exige users.edit)', security },
  }, async (request) => handleListAccessProfiles(request, routeDependencies));
  app.post('/api/access/profiles', {
    config: writeConfig,
    schema: { tags: ['Access'], summary: 'Cria um perfil de acesso próprio (exige users.edit)', security },
  }, async (request, reply) => handleCreateAccessProfile(request, reply, routeDependencies));
  app.put('/api/access/profiles/:id', {
    config: writeConfig,
    schema: { tags: ['Access'], summary: 'Altera um perfil de acesso próprio; perfil pronto responde 409 (exige users.edit)', security },
  }, async (request) => handleUpdateAccessProfile(request, routeDependencies));
  app.delete('/api/access/profiles/:id', {
    config: writeConfig,
    schema: { tags: ['Access'], summary: 'Exclui um perfil próprio sem membros; em uso ou pronto responde 409 (exige users.edit)', security },
  }, async (request) => handleDeleteAccessProfile(request, routeDependencies));
  app.put('/api/access/members/:userId', {
    config: writeConfig,
    schema: { tags: ['Access'], summary: 'Troca o perfil de acesso de um membro; nunca deixa a empresa sem dono; só o dono dá ou tira o perfil Contador (exige users.edit)', security },
  }, async (request) => handleAssignMemberProfile(request, routeDependencies));
}
