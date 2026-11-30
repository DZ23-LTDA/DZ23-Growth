import type { UsersService } from '../users/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    users: UsersService;
  }
}

export async function registerUsersPlugin(
  app: FastifyInstance,
  users: UsersService,
): Promise<void> {
  app.decorate('users', users);
}

