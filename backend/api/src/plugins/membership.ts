import type { FastifyInstance } from 'fastify';
import type { MembershipService } from '../membership/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    membership: MembershipService;
  }
}

export async function registerMembershipPlugin(
  app: FastifyInstance,
  membership: MembershipService,
): Promise<void> {
  app.decorate('membership', membership);
}
