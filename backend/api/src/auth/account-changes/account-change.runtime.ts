import { AccountChangeService } from './account-change.service.js';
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
    resetSecondFactor: (userId) => totpServiceFor(app).reset(userId),
    cancelPendingLogins: (userId) => totpServiceFor(app).cancelPendingLogins(userId),
  });
  services.set(app, created);
  return created;
}
