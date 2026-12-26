import { createServer } from 'node:http';

import { SignJWT } from 'jose';

import { ConfigService } from '../../api/src/config/config.service.js';
import { createRedisRuntimeClient } from '../../api/src/redis/connection/redis-client.adapter.js';
import { RedisService } from '../../api/src/redis/index.js';
import { buildTestApp } from './app.js';
import { validEnv } from './env.js';

/*
 * F7-LOTE-IA: o app com a análise do painel ligada a um modelo de mentira, que conta as chamadas. Com `redisUrl`, o limite usa o Redis de verdade; sem
 * ele, o Redis está fora do ar. Rodado como `tsx f7-lote-analise.ts servir`, é o segundo servidor, em outro processo: escuta só em 127.0.0.1, diz a
 * porta e termina quando recebe uma linha. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const day = '2026-07-02T00:00:00.000Z';
/** Cinco pessoas da mesma empresa: a rota tem limite próprio por pessoa, antes do limite da empresa. */
export const ANALYSTS = [1, 2, 3, 4, 5].map((number) => `manager-${number}`);
const people = {
  usersFallbackData: { users: ANALYSTS.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: day, updatedAt: day })) },
  membershipFallbackData: {
    tenantMemberships: ANALYSTS.map((actorId) => ({ actorId, tenantId: scope.tenantId, role: 'manager' as const, status: 'active' as const })),
    companyMemberships: ANALYSTS.map((actorId) => ({ actorId, ...scope, role: 'manager' as const, status: 'active' as const })),
  },
};

/** Cada tamanho de período é uma análise nova, fora da resposta guardada. */
export const analysisUrl = (days: number) => `/api/dashboard/insight?companyId=${scope.companyId}&from=${new Date(Date.parse('2026-11-30T00:00:00.000Z') - days * 86_400_000).toISOString()}&to=2026-11-30T00:00:00.000Z`;

/** A sessão de uma pessoa da empresa. Os dois servidores aceitam a mesma. */
export async function sessionOf(person: string) {
  const now = Math.floor(Date.now() / 1_000);
  const token = await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  return { authorization: `Bearer ${token}` };
}

export async function fakeModel() {
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume().on('end', () => {
      calls += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ message: { content: JSON.stringify({ headline: 'Resumo do período.', highlights: [{ chave: 'open_deals' }], risks: [], suggestedActions: [] }) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('sem porta');
  return { url: `http://127.0.0.1:${address.port}`, calls: () => calls, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

export async function buildAnalysisServer({ llmUrl, redisUrl }: { llmUrl: string; redisUrl?: string }) {
  const env = { SOFIA_LLM_PROVIDER: 'ollama', OLLAMA_URL: llmUrl, OLLAMA_MODEL: 'teste', OLLAMA_TIMEOUT_MS: '30000', RATE_LIMIT_MAX: '100000', ...(redisUrl ? { REDIS_URL: redisUrl, REDIS_CONNECTION_TIMEOUT: '5000', REDIS_COMMAND_TIMEOUT: '5000' } : {}) };
  const context = await buildTestApp(env, people);
  const { app } = context;
  Object.assign(app.workspaceRecords, { list: async () => ({ items: [], total: 0, page: 1, pageSize: 100 }), listAll: async () => [] });
  // O app de teste nasce com o Redis desligado.
  const redis = redisUrl ? new RedisService(ConfigService.fromEnv(validEnv(env)), createRedisRuntimeClient) : undefined;
  if (redis) Object.assign(app.redis, { consumeWindows: redis.consumeWindows.bind(redis) });
  await app.ready();
  return { app, headers: await sessionOf('manager-1'), close: async () => { await context.close(); await redis?.shutdown(); } };
}

if (process.argv[2] === 'servir') {
  const { F7_ANALISE_MODELO: llmUrl, F7_ANALISE_REDIS: redisUrl } = process.env;
  if (!llmUrl || !redisUrl) throw new Error('falta F7_ANALISE_MODELO ou F7_ANALISE_REDIS');
  const { app, close } = await buildAnalysisServer({ llmUrl, redisUrl });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('sem porta');
  process.stdout.write(`\nPORTA ${address.port}\n`);
  await new Promise((resolve) => process.stdin.once('data', resolve));
  process.stdin.pause();
  await close();
}
