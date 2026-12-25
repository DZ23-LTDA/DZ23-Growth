/**
 * F7-K4 (REQ-F7-075 e 077): o pedido que uma IA preparou e que só termina com a pessoa.
 *
 *   GET  /api/connection-operations/:id           a prévia, o que passou do limite e o resultado
 *   POST /api/connection-operations/:id/confirm   o toque: executa com a sessão da pessoa
 *   POST /api/connection-operations/:id/resolve   a pessoa conferiu por fora e diz o que houve com o pedido sem resultado
 *
 * Só sessão, e só a pessoa que pediu, na mesma empresa: para os outros o pedido não existe. O pedido sem resultado também aparece, e pode ser resolvido,
 * para quem o perfil deixa fazer a mesma ação. Token e chave respondem 401 antes do corpo: a conexão não resolve a própria dúvida.
 * Preparar e confirmar pela conexão não têm rota aqui: quem as abre são a API (K5) e o MCP (C3), com `app.connectionOperations`.
 */
import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { ConnectionOperations } from '../function-catalog/confirm.service.js';
import { isRecentSession } from '../oauth-server/consent.service.js';
import { requireHumanSession } from './delegated-auth.js';
import { sessionPerson } from './oauth-server.js';
import { documentBody, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConnectionOperationsOptions } from '../function-catalog/confirm.service.js';
import type { OperationPerson } from '../function-catalog/prepare.service.js';

declare module 'fastify' {
  interface FastifyInstance { connectionOperations: ConnectionOperations }
}

export interface ConnectionOperationsPluginDependencies extends Partial<ConnectionOperationsOptions> { now?: () => Date }

/** O que a pessoa leu, letra por letra. */
const confirmBody = z.strictObject({
  resumo: z.string().min(1).max(4_000),
  valorCents: z.number().int().nonnegative().nullable(),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u),
});

const resolveBody = z.strictObject({ aconteceu: z.boolean(), motivo: z.string().trim().min(5).max(500) });

const docs = (summary: string, description: string) => ({ tags: ['Conexões de IA'], security: [{ bearerAuth: [] }], summary, description });

export async function registerConnectionOperationRoutes(app: FastifyInstance, { now, ...options }: ConnectionOperationsPluginDependencies = {}): Promise<void> {
  const operations = new ConnectionOperations(app, { cardOf: (key) => app.getFunctionCatalog().get(key), ...options });
  app.decorate('connectionOperations', operations);

  const personOf = async (request: FastifyRequest): Promise<OperationPerson> => {
    const { tenantId, companyId, userId, access, sessionStartedAt } = await sessionPerson(app, request);
    return { tenantId, companyId, userId, access, authorization: request.headers.authorization ?? '', address: request.ip, recentSession: isRecentSession(sessionStartedAt, now?.() ?? new Date()), requestId: request.id };
  };
  const idOf = (request: FastifyRequest): string => (request.params as { id: string }).id;
  const human = { preValidation: async (request: FastifyRequest): Promise<void> => { requireHumanSession(request); } };

  app.get('/api/connection-operations/:id', { ...human, schema: { ...docs('Pedido preparado por uma IA', 'O que vai acontecer, o valor e por que precisa do toque. Só a pessoa que pediu, na mesma empresa; o pedido sem resultado, também quem o perfil deixa fazer a mesma ação. Outro caso → 404.'), ...semFiltros() } }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return successResponse(await operations.show(await personOf(request), idOf(request)), request.id);
  });

  app.post('/api/connection-operations/:id/confirm', {
    ...human, config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...docs('Confirma o pedido de uma IA', 'Corpo { resumo, valorCents, previewHash }, iguais aos da prévia. Executa uma vez só, com a sua sessão. Se o registro mudou, nada é feito e volta a prévia nova. Mudança de acesso, chave ou certificado exige ter entrado no DZ23 há no máximo 15 minutos.'), ...documentBody(confirmBody) },
  }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return successResponse(await operations.touch(await personOf(request), { pedido: idOf(request), ...confirmBody.parse(request.body) }), request.id);
  });

  app.post('/api/connection-operations/:id/resolve', {
    ...human, config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...docs('Diz o que houve com um pedido sem resultado', 'Corpo { aconteceu, motivo }. Para depois de conferir por fora (no banco, com o cliente, na SEFAZ). Nada é executado, e o limite que o pedido gastou não volta. Fica registrado quem disse e por quê. Pedido que já tem resultado → 409.'), ...documentBody(resolveBody) },
  }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return successResponse(await operations.resolve(await personOf(request), idOf(request), resolveBody.parse(request.body)), request.id);
  });
}
