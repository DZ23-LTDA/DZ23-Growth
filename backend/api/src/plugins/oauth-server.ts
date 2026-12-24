/**
 * F7-B3 (REQ-F7-031, 032 e 050; ADR-0011): rotas do servidor OAuth 2.1.
 *
 *   GET  /.well-known/oauth-authorization-server            público
 *   GET  /.well-known/oauth-protected-resource[/api/v1|/mcp] público
 *   GET  /oauth/authorize                                   público: leva à tela /autorizar do DZ23; não confere nem busca nada
 *   POST /oauth/token, POST /oauth/revoke                   aplicativo (formulário; código + PKCE, renovação ou token)
 *   GET  /api/oauth/consent                                 sessão: o que a tela mostra
 *   POST /api/oauth/consent                                 sessão recente, da mesma origem e com o formulário da própria tela
 *   GET  /api/oauth/grants, DELETE /api/oauth/grants/:id    sessão: os aplicativos da pessoa; dono e administrador, os da empresa
 *
 * Nada aqui registra código, token, `state` nem o endereço de retorno (R-F7-24): o log guarda só o molde da rota e o código do erro.
 * Os limites valem somados entre os processos, no Redis (R-F7-45); com o Redis fora, cada processo segura sozinho o mesmo limite.
 *
 * Junção: `app.ts` registra depois de `registerAccessControl`. As rotas que aceitam token vêm de `delegated-auth.ts`.
 */
import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { PUBLIC_SCOPES } from '../../../shared/src/public-scopes.js';
import { auditHook, auditSinkOf } from '../audit-trail/index.js';
import { connectionChoiceBody } from '../connection-permissions/index.js';
import { errorResponse, successResponse } from '../core/responses.js';
import { normalizeError } from '../core/errors.js';
import { addressWindow, sharedRateLimiterOf } from '../public-api/v1/rate-limit.js';
import { ConsentService } from '../oauth-server/consent.service.js';
import { DelegatedPrincipalService } from '../oauth-server/delegated-principal.js';
import { ClientMetadataResolver, OAuthError, OAuthService, PostgresOAuthRepository, createOAuthRepository } from '../oauth-server/index.js';
import { authorizationServerMetadata, oauthEndpoints, oauthResources, protectedResourceMetadata } from '../oauth-server/metadata.js';
import { AuthPluginError, assertAllowedAuthOrigin, requireAuthentication } from '../security/index.js';
import { createTenantContext } from '../tenant/index.js';
import { requireHumanSession } from './delegated-auth.js';
import { logHandledRequestError } from './error-handler.js';
import { requireOAuthAdmin } from './oauth-clients.js';
import { documentBody, documentQuery } from './openapi-request-body.js';
import { rateLimitError } from './security.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { ConsentPerson } from '../oauth-server/consent.service.js';
import type { OAuthRepository, OAuthScope, OAuthServiceOptions } from '../oauth-server/index.js';
import type { OAuthEndpoints } from '../oauth-server/metadata.js';
import type { DelegatedRoute } from './delegated-auth.js';

export interface OAuthServerPluginDependencies {
  /** Padrão: Postgres. */
  repository?: OAuthRepository;
  /** Padrão: busca o documento do aplicativo pela internet, só em endereço público. */
  clientMetadata?: OAuthServiceOptions['clientMetadata'];
  now?: () => Date;
  /** Só o app de teste troca a lista de produção (`DELEGATED_ROUTES`). */
  delegatedRoutes?: readonly DelegatedRoute[];
}

declare module 'fastify' {
  interface FastifyInstance {
    oauthServer: { endpoints: OAuthEndpoints; service: OAuthService; repository: OAuthRepository; principals: DelegatedPrincipalService };
  }
}

const AUTHORIZE_PARAMS = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'resource', 'code_challenge', 'code_challenge_method'] as const;
const FORM_LIMIT = 16 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const minute = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
const personKey = (request: FastifyRequest): string => `pessoa:${request.actor?.id ?? request.ip}`;
/** O mesmo limite, somado entre os processos. O de cima, por processo, continua: é ele que segura com o Redis fora. */
const summed = (app: FastifyInstance, purpose: string, max: number, keyOf: (request: FastifyRequest) => string = (request) => request.ip) => async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
  const decision = await sharedRateLimiterOf(app).consumeShared([addressWindow(`oauth-${purpose}`, keyOf(request), max)]);
  if (!decision || decision.allowed) return;
  reply.header('Retry-After', String(decision.resetSeconds));
  throw rateLimitError(429, decision.resetSeconds * 1000);
};
/** Por pessoa, depois da sessão conferida: várias pessoas no mesmo endereço não se atrapalham. */
const perPerson = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute', hook: 'preHandler' as const, keyGenerator: personKey } });

const consentBody = z.object({
  params: z.record(z.string().max(60), z.string().max(4096)),
  requestHash: z.string().max(128), formToken: z.string().max(128), companyId: z.string().max(200), decision: z.enum(['permitir', 'recusar']), scopes: z.array(z.string().max(60)).max(50),
  connection: connectionChoiceBody.optional().describe('O que o aplicativo pode no catálogo de funções. Sem isto: só consultar.'),
}).strict();
// Só para a documentação: quem confere o formulário é a classe `Form` (parâmetro repetido, vazio e desconhecido seguem o OAuth 2.1).
const field = z.string().optional();
const tokenForm = z.object({
  grant_type: z.enum(['authorization_code', 'refresh_token']), client_id: field.describe('Aqui ou no Authorization: Basic, nunca nos dois.'), client_secret: field, resource: field,
  code: field.describe('Obrigatório com authorization_code.'), code_verifier: field.describe('Obrigatório com authorization_code (PKCE S256).'), redirect_uri: field,
  refresh_token: field.describe('Obrigatório com refresh_token.'), scope: field,
});
const revokeForm = z.object({ token: z.string(), client_id: field, client_secret: field });
const grantsQuery = z.object({ todos: z.enum(['true', 'false']).optional() });

const docs = (summary: string, description: string, session = false) => ({ tags: ['OAuth'], summary, description, ...(session ? { security: [{ bearerAuth: [] }] } : { security: [] }) });

export async function registerOAuthServerRoutes(app: FastifyInstance, config: ConfigService, dependencies: OAuthServerPluginDependencies = {}): Promise<void> {
  const endpoints = oauthEndpoints(config.get('API_PUBLIC_URL'));
  // Em produção é sempre o Postgres, sem perguntar se ele está no ar: com o banco fora o app sobe, avisa que não está pronto e o OAuth nega.
  const repository = dependencies.repository ?? (config.get('NODE_ENV') === 'production' ? new PostgresOAuthRepository(app.database) : await createOAuthRepository(config, app.database));
  const clock = dependencies.now ? { now: dependencies.now } : {};
  const service = new OAuthService({
    repository, issuer: endpoints.issuer, resources: oauthResources(endpoints), clientMetadata: dependencies.clientMetadata ?? new ClientMetadataResolver({ issuer: endpoints.issuer }), ...clock,
  });
  const principals = new DelegatedPrincipalService({ oauth: service, repository, users: app.users, membership: app.membership, access: { effectiveFor: (...input) => app.access.effectiveFor(...input) }, ...clock });
  app.decorate('oauthServer', { endpoints, service, repository, principals });
  const consents = new ConsentService({
    oauth: service, secret: config.get('JWT_SECRET'), ...clock,
    companyName: async (scope) => (await app.companies.getCompanyById(systemContext(scope), scope.companyId))?.name ?? 'Empresa sem nome',
    cards: () => app.getFunctionCatalog().cards,
  });

  /* ---------------------------------------------------------------- Documentos públicos */

  const open = { authentication: 'custom' as const, ...minute(120) };
  app.get('/.well-known/oauth-authorization-server', { config: open, schema: docs('Metadados do servidor de autorização', 'RFC 8414. Só código com PKCE S256; sem registro dinâmico.') }, async () => authorizationServerMetadata(endpoints));
  // Sem caminho, responde pelo MCP: é onde o cliente procura quando não acha o endereço completo.
  for (const [path, key] of [['', 'mcp'], ['/mcp', 'mcp'], ['/api/v1', 'api']] as const) {
    app.get(`/.well-known/oauth-protected-resource${path}`, { config: open, schema: docs(`Metadados do recurso protegido (${key === 'mcp' ? 'MCP' : 'API'})`, 'RFC 9728: diz qual servidor autoriza e as permissões de leitura.') }, async () => protectedResourceMetadata(endpoints, key));
  }

  /* ---------------------------------------------------------------- Autorização */

  app.get('/oauth/authorize', { config: { authentication: 'custom', ...minute(60) }, schema: docs('Começa a autorização', 'Leva à tela de autorização do DZ23 com os parâmetros do pedido. A conferência acontece na tela, com a pessoa e a empresa.') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const target = new URL('/autorizar', config.get('APP_PUBLIC_URL'));
    for (const name of AUTHORIZE_PARAMS) {
      const value = query[name];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.length > 4096) throw new OAuthError('invalid_request', 'O pedido traz um parâmetro repetido ou em formato inválido.');
      target.searchParams.set(name, value);
    }
    secretResponse(reply);
    return reply.redirect(target.toString(), 302);
  });

  const consentScreen = async (request: FastifyRequest): Promise<void> => {
    requireHumanSession(request);
    await app.workspaceModuleAccess.assertEnabled(companyOf(request), 'api-dev', { requireExternalReadiness: false });
  };


  app.get('/api/oauth/consent', {
    preValidation: consentScreen, config: perPerson(30), preHandler: summed(app, 'consentimento-ver', 30, personKey),
    schema: docs('O que a tela de autorização mostra', 'Mesmos parâmetros de /oauth/authorize. Devolve aplicativo, domínio de retorno, empresa, permissões (o que muda dado nunca vem marcado), avisos, prazo, como desligar e o formToken. '
      + 'Pedido inválido com retorno já conferido traz details.returnTo para voltar ao aplicativo.', true),
  }, async (request, reply) => {
    secretResponse(reply);
    try {
      return successResponse(await consents.view(request.query as Record<string, unknown>, await sessionPerson(app, request)), request.id);
    } catch (error) {
      return returnToApp(error, request, reply);
    }
  });

  app.post('/api/oauth/consent', {
    preValidation: async (request) => {
      await consentScreen(request);
      // Sem Origin não dá para saber de onde veio o clique: recusa em qualquer ambiente.
      if (!request.headers.origin) throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Autorize pela tela do DZ23.', 403);
      assertAllowedAuthOrigin(request, config);
    },
    config: perPerson(10), preHandler: summed(app, 'consentimento-decidir', 10, personKey),
    schema: { ...docs('Permitir ou recusar o aplicativo', 'Corpo { params, requestHash, formToken, companyId, decision: permitir | recusar, scopes, connection? }. Permitir exige ter entrado no DZ23 há no máximo 15 minutos. Devolve { redirectTo }: '
      + 'navegue até lá na hora e não guarde.', true), ...documentBody(consentBody) },
  }, async (request, reply) => {
    secretResponse(reply);
    const person = await sessionPerson(app, request);
    try {
      return successResponse(await consents.decide(consentBody.parse(request.body), person, safeRequestId(request), auditHook(request, auditSinkOf(app))), request.id);
    } catch (error) {
      return returnToApp(error, request, reply);
    }
  });

  /* ---------------------------------------------------------------- Aplicativos conectados */

  app.get('/api/oauth/grants', { preValidation: async (request) => { requireHumanSession(request); companyOf(request); }, schema: { ...docs('Aplicativos conectados', 'Os da própria pessoa. Com todos=true, os da empresa (dono ou administrador).', true), ...documentQuery(grantsQuery) } }, async (request) => {
    const everyone = grantsQuery.parse(request.query).todos === 'true';
    if (everyone) await requireOAuthAdmin(request);
    const found = await service.listGrants(companyOf(request), everyone ? undefined : requireAuthentication(request).id);
    return successResponse(found.map(({ grant, clientName }) => ({
      id: grant.id, clientName, clientId: grant.clientId, userId: grant.userId, resource: grant.resource, scopes: grant.scopes.map((scope) => ({ scope, label: PUBLIC_SCOPES[scope].label })),
      createdAt: grant.createdAt, lastUsedAt: grant.lastUsedAt,
    })), request.id);
  });

  app.delete('/api/oauth/grants/:id', { preValidation: async (request) => { requireHumanSession(request); companyOf(request); }, config: perPerson(30), preHandler: summed(app, 'desconectar', 30, personKey), schema: docs('Desconectar um aplicativo', 'Vale na hora. Dono e administrador desconectam o de qualquer pessoa da empresa.', true) }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const scope = companyOf(request);
    const isAdmin = await requireOAuthAdmin(request).then(() => true, () => false);
    const done = UUID.test(id) && await service.revokeGrant({ ...scope, grantId: id, ...(isAdmin ? {} : { userId: requireAuthentication(request).id }), requestId: safeRequestId(request) });
    if (!done) return reply.code(404).send(errorResponse({ code: 'OAUTH_RECORD_NOT_FOUND', message: 'Registro não encontrado.', requestId: request.id }));
    return successResponse({ id, disconnected: true }, request.id);
  });

  /* ---------------------------------------------------------------- Troca, renovação e revogação */

  await app.register(async (scoped) => {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: FORM_LIMIT }, (_request, body, done) => done(null, parseForm(String(body))));
    scoped.setErrorHandler(async (error, request, reply) => sendOAuthError(error, request, reply));

    scoped.post('/oauth/token', { onRequest: summed(app, 'token', 120), config: { authentication: 'custom', ...minute(120) }, schema: { ...docs('Troca o código ou renova o acesso', 'Formulário. grant_type authorization_code (code, code_verifier) ou refresh_token. Erros no formato do OAuth 2.1.'), ...documentBody(tokenForm), consumes: ['application/x-www-form-urlencoded'] } }, async (request, reply) => {
      secretResponse(reply);
      const form = new Form(request.body);
      const grantType = form.required('grant_type');
      if (grantType !== 'authorization_code' && grantType !== 'refresh_token') return reply.code(400).send({ error: 'unsupported_grant_type', error_description: 'Só authorization_code e refresh_token são aceitos.' });
      const common = { ...clientCredentials(request, form), resource: form.optional('resource'), requestId: safeRequestId(request) };
      if (grantType === 'authorization_code') return service.exchangeCode({ ...common, code: form.required('code'), codeVerifier: form.required('code_verifier'), redirectUri: form.optional('redirect_uri') });
      return service.refresh({ ...common, refreshToken: form.required('refresh_token'), scope: form.optional('scope') });
    });

    scoped.post('/oauth/revoke', { onRequest: summed(app, 'revogar', 60), config: { authentication: 'custom', ...minute(60) }, schema: { ...docs('Revoga um token', 'RFC 7009. Token desconhecido também responde 200.'), ...documentBody(revokeForm), consumes: ['application/x-www-form-urlencoded'] } }, async (request, reply) => {
      secretResponse(reply);
      const form = new Form(request.body);
      await service.revoke({ ...clientCredentials(request, form), token: form.required('token'), requestId: safeRequestId(request) });
      return reply.code(200).send({});
    });
  });
}

/** A pessoa na tela, a empresa da sessão, o perfil dela agora e quando ela entrou no DZ23. */
export async function sessionPerson(app: FastifyInstance, request: FastifyRequest): Promise<ConsentPerson> {
  const actor = requireAuthentication(request);
  const sessionId = request.authContext?.sessionId;
  const session = sessionId ? await app.sessions.getSessionById(sessionId) : undefined;
  if (!sessionId || !session || session.userId !== actor.id) throw new AuthPluginError('AUTH_REQUIRED', 'Entre no DZ23 para continuar.');
  return { ...companyOf(request), userId: actor.id, sessionId, sessionStartedAt: new Date(session.createdAt), access: await app.access.forRequest(request) };
}

/** Empresa da sessão. */
function companyOf(request: FastifyRequest): OAuthScope {
  const { tenantId, companyId } = request.membershipContext ?? {};
  if (!tenantId || !companyId) throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Escolha uma empresa para continuar.', 403);
  return { tenantId, companyId };
}

function systemContext({ tenantId }: OAuthScope) {
  return createTenantContext({ identity: { tenantId }, scope: 'tenant', source: 'system_operation', systemOperation: true, policy: { allowSystemOperation: true } });
}

/** Resposta que leva (ou pode levar) segredo ou endereço: sem cache, sem referência e fora de moldura. */
function secretResponse(reply: FastifyReply): void {
  reply.headers({ 'cache-control': 'no-store', pragma: 'no-cache', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" });
}

/** Erro que o aplicativo pode receber volta com o endereço para a tela oferecer "voltar ao aplicativo"; o endereço não vai para o log. */
function returnToApp(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (!(error instanceof OAuthError) || !error.redirectTo) throw error;
  logHandledRequestError(request.log, normalizeError(error), error);
  return reply.code(error.statusCode).send(errorResponse({ code: error.code, message: error.message, requestId: request.id, details: { returnTo: error.redirectTo } }));
}

/**
 * O id da requisição vem do cliente. Na trilha ele tem limite de tamanho: um id grande demais faria a gravação falhar e desfaria a
 * derrubada da família. E ninguém pode usá-lo para pôr um token na trilha.
 */
function safeRequestId(request: FastifyRequest): string {
  return /^[A-Za-z0-9._:-]{1,100}$/u.test(request.id) && !request.id.includes('dz23_') ? request.id : randomUUID();
}

function parseForm(body: string): Record<string, string | string[]> {
  const form: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  for (const [name, value] of new URLSearchParams(body)) form[name] = name in form ? [form[name]!, value].flat() : value;
  return form;
}

class Form {
  private readonly values: Record<string, unknown>;

  constructor(body: unknown) {
    this.values = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
  }

  /** Parâmetro repetido é recusado; vazio conta como ausente (OAuth 2.1 §3.2). */
  optional(name: string): string | undefined {
    const value = this.values[name];
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string') throw new OAuthError('invalid_request', 'O pedido traz um parâmetro repetido ou em formato inválido.');
    return value;
  }

  required(name: string): string {
    const value = this.optional(name);
    if (value === undefined) throw new OAuthError('invalid_request', `Falta o parâmetro ${name}.`);
    return value;
  }
}

/** `client_id` e segredo no formulário ou no `Authorization: Basic` (RFC 6749 §2.3.1), nunca nos dois. */
function clientCredentials(request: FastifyRequest, form: Form): { clientId: string; clientSecret?: string | undefined } {
  const header = request.headers.authorization;
  const clientSecret = form.optional('client_secret');
  if (!header) return { clientId: form.required('client_id'), clientSecret };
  const invalid = () => new OAuthError('invalid_request', 'A identificação do aplicativo está em formato inválido.');
  const encoded = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/iu.exec(header)?.[1];
  const [, id, secret] = /^([^:]*):(.*)$/su.exec(Buffer.from(encoded ?? '', 'base64').toString('utf8')) ?? [];
  if (!id || secret === undefined || clientSecret !== undefined) throw invalid();
  let basic: { clientId: string; clientSecret: string };
  try {
    basic = { clientId: decodeURIComponent(id.replace(/\+/gu, ' ')), clientSecret: decodeURIComponent(secret.replace(/\+/gu, ' ')) };
  } catch {
    throw invalid();
  }
  if ((form.optional('client_id') ?? basic.clientId) !== basic.clientId) throw invalid();
  return basic;
}

/** Erros no formato do OAuth 2.1 §3.2.4. O texto é fixo; erro inesperado só diz `server_error`. */
function sendOAuthError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const normalized = normalizeError(error);
  logHandledRequestError(request.log, normalized, error);
  secretResponse(reply);
  if (error instanceof OAuthError) {
    if (error.error === 'invalid_client' && request.headers.authorization) reply.header('WWW-Authenticate', 'Basic realm="oauth"');
    return reply.code(error.statusCode).send({ error: error.error, error_description: error.message });
  }
  const status = normalized.statusCode;
  const code = status === 401 ? 'invalid_client' : status === 429 ? 'slow_down' : status < 500 ? 'invalid_request' : 'server_error';
  return reply.code(status).send({ error: code, error_description: status < 500 ? normalized.message : 'Não foi possível concluir agora. Tente de novo em instantes.' });
}
