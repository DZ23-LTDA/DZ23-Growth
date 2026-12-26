/**
 * F7-K4 (REQ-F7-075 e 077): o pedido que uma IA preparou e que só termina com a pessoa.
 *
 *   GET  /api/connection-operations               os pedidos sem resultado que a pessoa pode resolver, ou os que alguém já resolveu
 *   GET  /api/connection-operations/:id           a prévia, o que passou do limite e o resultado
 *   POST /api/connection-operations/:id/confirm   o toque: executa com a sessão da pessoa
 *   POST /api/connection-operations/:id/resolve   a pessoa conferiu por fora e diz o que houve com o pedido sem resultado
 *
 * Só sessão. Quem pediu vê o próprio pedido, na empresa da sessão. Se ele ficou sem resultado, ou se alguém já o resolveu, também o vê quem tem perfil para
 * fazer a mesma ação, e essa pessoa pode resolver. Para os outros o pedido não existe. Token e chave respondem 401 antes do corpo: a conexão não resolve a própria dúvida.
 * Preparar e confirmar pela conexão não têm rota aqui: quem as abre são a API (K5) e o MCP (C3), com `app.connectionOperations`.
 */
import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { CURSOR, ConnectionOperations } from '../function-catalog/confirm.service.js';
import { isRecentSession } from '../oauth-server/consent.service.js';
import { requireHumanSession } from './delegated-auth.js';
import { sessionPerson } from './oauth-server.js';
import { documentBody, documentQuery, documentResponse, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConnectionOperationsOptions } from '../function-catalog/confirm.service.js';
import type { OperationScreenView, OperationView } from '../function-catalog/outcome.service.js';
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

const listQuery = z.strictObject({
  situacao: z.enum(['duvida', 'historico']).default('duvida').describe('duvida: os sem resultado, que ainda precisam de uma pessoa. historico: os que alguém resolveu nos últimos 90 dias.'),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  depois: z.string().regex(CURSOR).optional().describe('O valor de proxima da página anterior.'),
});

/** O contrato do que volta. O tipo segura: campo novo na resposta não compila enquanto não estiver aqui. */
const instant = z.iso.datetime();
const operationFields = {
  pedido: z.uuid(), situacao: z.enum(['aguardando', 'precisa_toque', 'em_andamento', 'concluida', 'falhou', 'incerto', 'cancelado', 'expirado', 'mudou']),
  funcao: z.string(), titulo: z.string(), resumo: z.string(), valorCents: z.number().int().nullable(), efeitos: z.array(z.string()), destinatarios: z.array(z.string()), desfaz: z.boolean(), comoDesfazer: z.string().nullable(),
  previewHash: z.string(), validoAte: instant, mensagem: z.string().describe('A frase para mostrar. No pedido que uma pessoa resolveu, traz o motivo que ela escreveu.'),
  link: z.string().optional().describe('Só em precisa_toque.'),
  resultado: z.object({ status: z.number().int().nullable(), dados: z.unknown(), textoDeFora: z.boolean() }).optional(),
  pedidoEmDuvida: z.uuid().optional().describe('O pedido igual, sem resultado, que precisa ser resolvido antes.'),
  mudancas: z.array(z.string()).optional().describe('Só em mudou.'), novoPedido: z.looseObject({ pedido: z.uuid() }).optional().describe('Só em mudou: a prévia nova, com os mesmos campos.'),
} satisfies Record<keyof OperationView, z.ZodType>;
const operationAnswer = z.object(operationFields);
const screenAnswer = z.object({
  ...operationFields,
  conexao: z.string().describe('O nome da conexão que pediu.'), quando: instant.nullable().describe('Quando a ação começou.'),
  conferir: z.object({ deFora: z.string().nullable().describe('Quem está fora do DZ23 e pode ter recebido.'), tela: z.string().nullable().describe('A tela do DZ23 onde conferir.') }).nullable().describe('Só no pedido sem resultado.'),
  naoAconteceuApos: instant.nullable().describe('Até esta hora a ação ainda pode estar rodando, e "não aconteceu" é recusado. Vazio: já pode.'),
  efeitoGravadoEm: instant.nullable().describe('Quando o DZ23 gravou a ação. No pedido sem resultado, "não aconteceu" é recusado.'),
  conferencia: z.object({ quando: instant, quem: z.string(), aconteceu: z.boolean() }).nullable().describe('A pessoa que conferiu por fora e respondeu.'),
} satisfies Record<keyof OperationScreenView, z.ZodType>);
const listAnswer = z.object({ itens: z.array(screenAnswer), haMais: z.boolean(), proxima: z.string().nullable().describe('Mande em depois para receber a próxima página. Vazio: acabou.') });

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

  app.get('/api/connection-operations', {
    ...human,
    schema: { ...docs('Pedidos de IA para conferir', 'Os pedidos que ficaram sem resultado e que esta pessoa pode resolver, ou os que alguém já resolveu. Só os que ela pediu e os que o perfil dela deixa fazer.'), ...documentQuery(listQuery), ...documentResponse({ 200: { description: 'A lista. haMais: há outros além do limite.', schema: listAnswer } }) },
  }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { situacao, limit, depois } = listQuery.parse(request.query);
    return successResponse(await operations.list(await personOf(request), situacao, limit, depois), request.id);
  });

  app.get('/api/connection-operations/:id', { ...human, schema: { ...docs('Pedido preparado por uma IA', 'O que vai acontecer, o valor e por que precisa do toque. Quem pediu vê o próprio pedido, na empresa da sessão. Se ele ficou sem resultado, ou se alguém já o resolveu, também o vê quem tem perfil para fazer a mesma ação. Para os outros, 404.'), ...semFiltros(), ...documentResponse({ 200: { description: 'O pedido.', schema: screenAnswer } }) } }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return successResponse(await operations.show(await personOf(request), idOf(request)), request.id);
  });

  app.post('/api/connection-operations/:id/confirm', {
    ...human, config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...docs('Confirma o pedido de uma IA', 'Corpo { resumo, valorCents, previewHash }, iguais aos da prévia. Executa uma vez só, com a sua sessão. Se o registro mudou, nada é feito e volta a prévia nova. Mudança de acesso, chave ou certificado exige ter entrado no DZ23 há no máximo 15 minutos.'), ...documentBody(confirmBody), ...documentResponse({ 200: { description: 'Como o pedido ficou.', schema: operationAnswer } }) },
  }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return successResponse(await operations.touch(await personOf(request), { pedido: idOf(request), ...confirmBody.parse(request.body) }), request.id);
  });

  app.post('/api/connection-operations/:id/resolve', {
    ...human, config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { ...docs('Diz o que houve com um pedido sem resultado', 'Corpo { aconteceu, motivo }. Para depois de conferir por fora (no banco, com o cliente, na SEFAZ). Nada é executado, e o limite que o pedido gastou não volta. Fica registrado quem disse e por quê, e a conexão lê o motivo sem documento, telefone nem e-mail. Pedido que já tem resultado → 409. "Não aconteceu" com a ação ainda podendo estar rodando → 409, com a hora em que libera. "Não aconteceu" quando o DZ23 já gravou a ação → 409.'), ...documentBody(resolveBody), ...documentResponse({
      200: { description: 'O pedido, já com a resposta da pessoa ou com o resultado que o DZ23 conseguiu provar.', schema: screenAnswer },
      409: { description: 'OPERATION_STILL_RUNNING: a ação ainda pode estar rodando; details.liberaEm diz quando tentar. OPERATION_EFFECT_RECORDED: o DZ23 já gravou a ação, e só "aconteceu" é aceito. OPERATION_NOT_IN_DOUBT: não há o que resolver.', schema: z.object({ liberaEm: instant.optional() }) },
    }) },
  }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return successResponse(await operations.resolve(await personOf(request), idOf(request), resolveBody.parse(request.body)), request.id);
  });
}
