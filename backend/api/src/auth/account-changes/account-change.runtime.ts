import { AccountChangeService } from './account-change.service.js';
import { InMemorySecondFactorRequestRepository } from '../second-factor-requests/second-factor-request.repository.js';
import { totpServiceFor } from '../totp/index.js';

import type { FastifyInstance } from 'fastify';

/** Um serviço por app, montado com os serviços já registrados nele. */
const services = new WeakMap<FastifyInstance, AccountChangeService>();

export function accountChangesFor(app: FastifyInstance): AccountChangeService {
  const existing = services.get(app);
  if (existing) return existing;
  const created = new AccountChangeService({
    config: app.config,
    database: app.database,
    users: app.users,
    credentials: app.credentials,
    sessions: app.sessions,
    membership: app.membership,
    accountFlows: app.accountFlows,
    audit: app.authSessionAudit,
    apiKeys: app.developerApiKeys,
    access: () => app.access,
    secondFactor: {
      isEnabled: (userId) => totpServiceFor(app).isEnabled(userId),
      newestMethodAt: (userId) => totpServiceFor(app).newestMethodAt(userId),
      lastUsedAt: (userId) => totpServiceFor(app).lastUsedAt(userId),
      reset: (userId) => totpServiceFor(app).reset(userId),
      cancelPendingLogins: (userId) => totpServiceFor(app).cancelPendingLogins(userId),
    },
    secondFactorEnforced: () => app.secondFactorPolicy.enforced(),
    secondFactorRequests: new InMemorySecondFactorRequestRepository(),
  });
  services.set(app, created);
  return created;
}