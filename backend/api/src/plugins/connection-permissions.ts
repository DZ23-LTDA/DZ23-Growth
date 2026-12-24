/**
 * F7-K2 (REQ-F7-032, 050 e 075): o que cada conexão pode, na tela do DZ23.
 *
 *   GET  /api/connections/settings              assistentes de IA e limite do dia da empresa (quem administra)
 *   PUT  /api/connections/settings              idem
 *   GET  /api/connections/:id/permissions       escolhas, limites, gasto de hoje, novidades e pausa
 *   PUT  /api/connections/:id/permissions       muda grupos e áreas, aceita novidades e muda limites
 *   POST /api/connections/:id/pause | resume    vale na chamada seguinte, em todas as instâncias
 *
 * `:id` é o da autorização (`GET /api/oauth/grants`) ou o da chave de API. Só sessão de pessoa: token e chave respondem 401, antes do corpo.
 * Desligar de vez é desconectar o aplicativo ou revogar a chave, que já existem.
 *
 * Junção: `app.ts` registra depois de `registerOAuthClientRoutes`.
 */
import { auditHook, auditSinkOf } from '../audit-trail/index.js';
import { ConnectionError, ConnectionPermissionsService, companySettingsBody, permissionsBody, type ConnectionViewer } from '../connection-permissions/index.js';
import { successResponse } from '../core/responses.js';
import { isRecentSession } from '../oauth-server/consent.service.js';
import { requireHumanSession } from './delegated-auth.js';
import { requireOAuthAdmin } from './oauth-clients.js';
import { sessionPerson } from './oauth-server.js';
import { documentBody, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface ConnectionPermissionsPluginDependencies {
  /** Padrão: Postgres e o catálogo do app. */
  service?: Pick<ConnectionPermissionsService, 'view' | 'change' | 'pause' | 'resume' | 'companySettings' | 'changeCompanySettings'>;
  now?: () => Date;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const docs = (summary: string, description: string) => ({ tags: ['OAuth'], security: [{ bearerAuth: [] }], summary, description });
const limit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

export async function registerConnectionPermissionRoutes(app: FastifyInstance, dependencies: ConnectionPermissionsPluginDependencies = {}): Promise<void> {
  const service = dependencies.service ?? new ConnectionPermissionsService({ database: app.database, cards: () => app.getFunctionCatalog().cards });
  const viewerOf = async (request: FastifyRequest): Promise<ConnectionViewer> => {
    const { tenantId, companyId, userId, access, sessionStartedAt } = await sessionPerson(app, request);
    const admin = await requireOAuthAdmin(request).then(() => true, () => false);
    return { tenantId, companyId, userId, access, admin, recentSession: isRecentSession(sessionStartedAt, dependencies.now?.() ?? new Date()) };
  };
  const idOf = (request: FastifyRequest): string => {
    const { id } = request.params as { id: string };
    if (!UUID.test(id)) throw new ConnectionError('CONNECTION_NOT_FOUND');
    return id;
  };
  const audit = (request: FastifyRequest) => auditHook(request, auditSinkOf(app));
  const human = { preValidation: async (request: FastifyRequest): Promise<void> => { requireHumanSession(request); } };
  const admins = { preValidation: async (request: FastifyRequest): Promise<void> => { await requireOAuthAdmin(request); } };

  app.get('/api/connections/settings', { ...admins, schema: { ...docs('Conexões da empresa', 'Assistentes de IA ligados e o limite do dia somado de todas as conexões. Só dono ou administrador.'), ...semFiltros() } }, async (request) =>
    successResponse(await service.companySettings(await viewerOf(request)), request.id));

  app.put('/api/connections/settings', { ...admins, config: limit, schema: { ...docs('Muda as conexões da empresa', 'Corpo { mcpEnabled?, dayCents? }. Ligar os assistentes ou subir o limite exige ter entrado no DZ23 há no máximo 15 minutos.'), ...documentBody(companySettingsBody) } }, async (request) =>
    successResponse(await service.changeCompanySettings(await viewerOf(request), companySettingsBody.parse(request.body), audit(request)), request.id));

  app.get('/api/connections/:id/permissions', { ...human, schema: { ...docs('O que uma conexão pode', 'A da própria pessoa; quem administra vê a de qualquer um. Outro caso → 404.'), ...semFiltros() } }, async (request) =>
    successResponse(await service.view(await viewerOf(request), idOf(request)), request.id));

  app.put('/api/connections/:id/permissions', {
    ...human, config: limit,
    schema: { ...docs('Muda o que uma conexão pode', 'Corpo { choice | allowed, catalogVersion?, limits? }. Ligar mais funções: só a própria pessoa, até onde o perfil dela vai. Limites: só dono ou administrador. '
      + 'Dar mais poder exige ter entrado no DZ23 há no máximo 15 minutos.'), ...documentBody(permissionsBody) },
  }, async (request) => successResponse(await service.change(await viewerOf(request), idOf(request), permissionsBody.parse(request.body), audit(request)), request.id));

  app.post('/api/connections/:id/pause', { ...human, config: limit, schema: docs('Pausa uma conexão', 'Vale na hora, em tudo, inclusive para o que já estava preparado. Não recebe corpo.') }, async (request) =>
    successResponse(await service.pause(await viewerOf(request), idOf(request), audit(request)), request.id));

  app.post('/api/connections/:id/resume', { ...human, config: limit, schema: docs('Retoma uma conexão', 'Quem pausou ou quem administra, com entrada de até 15 minutos. Não recebe corpo.') }, async (request) =>
    successResponse(await service.resume(await viewerOf(request), idOf(request), audit(request)), request.id));
}
