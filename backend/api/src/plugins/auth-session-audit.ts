import type { FastifyInstance } from 'fastify';
import type { AuthSessionAuditService } from '../auth/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    authSessionAudit: AuthSessionAuditService;
  }
}

export async function registerAuthSessionAuditPlugin(
  app: FastifyInstance,
  authSessionAudit: AuthSessionAuditService,
): Promise<void> {
  app.decorate('authSessionAudit', authSessionAudit);
}
