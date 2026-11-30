import type { RedisService } from '../redis/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    redis: RedisService;
  }
}

export async function registerRedisPlugin(app: FastifyInstance, redis: RedisService): Promise<void> {
  app.decorate('redis', redis);
}
