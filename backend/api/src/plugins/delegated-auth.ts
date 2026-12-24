/**
 * F7-B3 (REQ-F7-026, 032, 050 e 059; ADR-0011 §3.3): a guarda do token de aplicativo em TODAS as rotas.
 *
 * Por padrão, token não entra: só a rota que declara `config.delegated` E está em `DELEGATED_ROUTES` o aceita. Declarar sem estar na
 * lista, estar na lista sem existir, ou pedir aprovar ou excluir impede o app de subir.
 *
 * Numa rota declarada, a cada chamada e nesta ordem:
 *   onRequest      token deste recurso → pessoa, vínculo e perfil de agora (401/503) → escopo (403 insufficient_scope) → perfil
 *                  (403 ACCESS_*) → API ligada e no plano, e módulo do assunto (o mesmo erro da tela);
 *   preValidation  qualquer identificador de outra empresa no caminho, consulta, cabeçalho ou corpo → 404, igual ao inexistente.
 * Depois disso `requireAccess`, `resolveWorkspaceRecordScope` e `requirePermission` funcionam como na tela, com o acesso recortado.
 *
 * `request.authKind` diz quem chama: `sessao` (pessoa na tela), `delegado` (aplicativo), `chave_api` (chave de API na API v1) ou `nenhum`
 * (inclusive a chave de API antes de a rota conferir). Aprovar exige `requireHumanSession`.
 *
 * F7-K3: o despacho interno (`function-catalog/dispatcher.ts`) chama a rota da TELA em nome da pessoa. Isso não abre nada para fora: vale só
 * para o pedido que traz o bilhete em memória do próprio servidor, uma vez, na rota da ficha (`claimDispatch`). `DELEGATED_ROUTES` não
 * muda, e token na rota da tela continua 401. A pessoa e o perfil são lidos nesta chamada, com `authKind` `delegado` e `isOwner` falso.
 *
 * Junção: `app.ts` registra logo depois de `registerAuthPlugin`, antes de qualquer rota. A junção em `access.service.ts` faz
 * `app.access.forRequest` devolver o acesso recortado; sem ela, toda chamada com token falha fechada (500).
 */
import { PUBLIC_SCOPES } from '../../../shared/src/public-scopes.js';
import { requireAccess } from '../access-control/require-access.js';
import { claimDispatch } from '../function-catalog/dispatch-context.js';
import { DelegatedAuthError } from '../oauth-server/delegated-principal.js';
import { bearerChallenge } from '../oauth-server/metadata.js';
import { moduleMemoryOf } from '../public-api/v1/module-memory.js';
import { AuthPluginError, matchedRoutePath } from '../security/index.js';
import { companyBusinessUnitIds } from './pos-v2-sales.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessResource } from '../../../shared/src/access-control.js';
import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { DispatchTicket } from '../function-catalog/dispatch-context.js';
import type { DelegatedPrincipal, PersonLookup } from '../oauth-server/delegated-principal.js';
import type { DelegatedResourceKey } from '../oauth-server/metadata.js';

/** `chave_api` (F7-C2, R-F7-63): chave de API, conferida pela API v1. Nem ela nem `delegado` aprova ação. */
export type AuthKind = 'sessao' | 'delegado' | 'chave_api' | 'nenhum';
/** Um token nunca aprova nem exclui: essas ações não existem aqui. */
export type DelegatedAction = 'view' | 'create' | 'edit';

export type DelegatedRouteAccess =
  | { resource: DelegatedResourceKey; scope: PublicScope; action: DelegatedAction; /** Também aceita chave de API, que a própria rota confere. */ apiKey?: true }
  /** Uma rota, muitas ferramentas (MCP): cada ferramenta chama `requireDelegatedScope`. */
  | { resource: DelegatedResourceKey; scope: 'por-chamada' };

export type DelegatedRoute = DelegatedRouteAccess & { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string };

/** A lista fechada das rotas que aceitam token. Vazia até a C2 (`/api/v1`) e a C3 (`/mcp`), que acrescentam as suas aqui. */
export const DELEGATED_ROUTES: readonly DelegatedRoute[] = Object.freeze([]);

declare module 'fastify' {
  interface FastifyContextConfig {
    delegated?: DelegatedRouteAccess;
  }
  interface FastifyRequest {
    authKind: AuthKind;
    delegated: DelegatedPrincipal | undefined;
  }
}

/** Módulo que precisa estar ligado para cada assunto, o mesmo das telas. */
const MODULE_OF: Readonly<Partial<Record<AccessResource, string>>> = {
  customers: 'contacts', products: 'products', sales: 'crm', finance_receivables: 'finance', finance_payables: 'finance', bank_accounts: 'finance', fiscal: 'fiscal', inventory: 'inventory', reports: 'reports', sofia: 'sofia-ai',
};
const API_MODULE = 'api-dev';
/** Qualquer credencial do servidor OAuth: acesso, renovação, código ou segredo de aplicativo. */
const OAUTH_CREDENTIAL = /^dz23_o(?:at|rt|ac|cs)_/u;
const COMPANY_KEYS = new Set(['companyid', 'companyids', 'empresaid', 'empresaids', 'xcompanyid']);
const TENANT_KEYS = new Set(['tenantid', 'tenantids', 'inquilinoid', 'xtenantid']);

export async function registerDelegatedAuthPlugin(app: FastifyInstance, options: { routes?: readonly DelegatedRoute[] | undefined } = {}): Promise<void> {
  const pending = new Map<string, DelegatedRoute>();
  for (const route of options.routes ?? DELEGATED_ROUTES) {
    if (route.scope !== 'por-chamada') targetsOf(route.scope, route.action);
    pending.set(`${route.method} ${route.url}`, route);
  }
  const listed = new Map(pending);

  const memory = moduleMemoryOf(app);
  const dispatched = new WeakSet<FastifyRequest>();
  app.decorateRequest('authKind', 'nenhum');
  app.decorateRequest('delegated', undefined);

  app.addHook('onRoute', (route) => {
    const declared = route.config?.delegated;
    if (!declared) return;
    for (const method of [route.method].flat()) {
      // O HEAD nasce junto do GET e segue a mesma regra.
      const name = `${method === 'HEAD' ? 'GET' : method} ${route.url}`;
      const entry = listed.get(name);
      if (!entry || entry.resource !== declared.resource || entry.scope !== declared.scope || ('action' in entry ? entry.action : null) !== ('action' in declared ? declared.action : null)
        || ('apiKey' in entry && entry.apiKey === true) !== ('apiKey' in declared && declared.apiKey === true)) throw new Error(`DELEGATED_ROUTE_NOT_LISTED: ${name}`);
      if (route.config?.authentication !== 'custom') throw new Error(`DELEGATED_ROUTE_AUTHENTICATION: ${name}`);
      pending.delete(name);
    }
  });
  app.addHook('onReady', async () => {
    if (pending.size > 0) throw new Error(`DELEGATED_ROUTE_MISSING: ${[...pending.keys()].join(', ')}`);
  });

  app.addHook('onRequest', async (request, reply) => {
    request.delegated = undefined;
    request.authKind = request.authenticated ? 'sessao' : 'nenhum';
    const claim = claimDispatch(request);
    if (claim.status !== 'fora') {
      // O endereço montado caiu em outra rota, ou o pedido não é o que o servidor montou: igual a registro que não existe.
      if (claim.status === 'recusado' || request.routeOptions.config.delegated) throw new DelegatedAuthError('OAUTH_RECORD_NOT_FOUND');
      await identifyDispatched(app, request, claim.ticket);
      claim.markOrigin(await claim.ticket.gate);
      dispatched.add(request);
      return;
    }
    const credential = bearerOf(request);
    const declared = request.routeOptions.config.delegated;
    if (!declared) {
      // Vale também para rota pública e para as que conferem a própria credencial.
      if (credential && OAUTH_CREDENTIAL.test(credential) && matchedRoutePath(request)) throw new DelegatedAuthError('OAUTH_TOKEN_NOT_ACCEPTED');
      return;
    }
    if ('apiKey' in declared && declared.apiKey && credential && /^dz23_(?:live|test)_/u.test(credential)) return;
    await authenticate(app, request, reply, declared, credential);
  });
  // R-F7-44: mudança feita por uma pessoa nesta empresa apaga a memória de módulo e plano dela neste processo, antes de a resposta sair.
  app.addHook('onSend', async (request, reply) => {
    const companyId = request.membershipContext?.companyId;
    if ((request.authKind === 'sessao' || dispatched.has(request)) && companyId && reply.statusCode < 400 && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) memory.forget(companyId);
  });
  app.addHook('preValidation', async (request) => {
    if (request.delegated) assertOwnCompany(request, request.delegated);
  });
}

async function authenticate(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, declared: DelegatedRouteAccess, credential: string | null): Promise<void> {
  const { endpoints, principals } = app.oauthServer;
  const scope = declared.scope === 'por-chamada' ? undefined : declared.scope;
  if (!credential) {
    reply.header('WWW-Authenticate', bearerChallenge(endpoints, declared.resource, { scope }));
    throw new DelegatedAuthError('OAUTH_TOKEN_REQUIRED');
  }
  let principal: DelegatedPrincipal;
  try {
    principal = await principals.resolve(credential, endpoints.resources[declared.resource]);
  } catch (error) {
    if (error instanceof DelegatedAuthError && error.statusCode === 401) reply.header('WWW-Authenticate', bearerChallenge(endpoints, declared.resource, { error: 'invalid_token', scope }));
    else if (!(error instanceof DelegatedAuthError && error.statusCode < 500)) request.log.error({ event: 'delegated_access_unavailable', err: error instanceof Error && error.cause ? error.cause : error }, 'não foi possível conferir o acesso do aplicativo');
    throw error;
  }
  await identify(app, request, principal);

  try {
    if (declared.scope !== 'por-chamada') await requireDelegatedScope(request, declared.scope, declared.action);
    else await app.workspaceModuleAccess.assertEnabled(moduleScope(request, principal), API_MODULE, { requireExternalReadiness: false });
  } catch (error) {
    if (error instanceof DelegatedAuthError && error.code === 'OAUTH_INSUFFICIENT_SCOPE') reply.header('WWW-Authenticate', bearerChallenge(endpoints, declared.resource, { error: 'insufficient_scope', scope: error.requiredScope }));
    throw error;
  }
}

async function identify(app: FastifyInstance, request: FastifyRequest, principal: DelegatedPrincipal): Promise<void> {
  request.delegated = principal;
  request.authKind = 'delegado';
  request.authenticated = true;
  request.actor = principal.actor;
  request.authContext = principal.authContext;
  request.membershipContext = principal.membershipContext;
  request.userContext = principal.userContext;
  // Se alguém ler o perfil inteiro no lugar do recortado, o token teria o acesso todo da pessoa: melhor não responder.
  if (await app.access.forRequest(request) !== principal.access) throw new Error('DELEGATED_ACCESS_NOT_WIRED');
}

/** F7-K3: quem age é a pessoa do bilhete, como ela está AGORA. Não conseguir ler é negar. */
async function identifyDispatched(app: FastifyInstance, request: FastifyRequest, { functionKey, identity }: DispatchTicket): Promise<void> {
  if (identity.expiresAt.getTime() <= Date.now()) throw new DelegatedAuthError('OAUTH_TOKEN_INVALID');
  let found: PersonLookup;
  try {
    found = await app.oauthServer.principals.personNow(identity, { companyUnits: (scope) => companyBusinessUnitIds(app.database, scope) });
  } catch (cause) {
    request.log.error({ event: 'delegated_access_unavailable', functionKey, connectionId: identity.connectionId, err: cause }, 'não foi possível conferir o acesso da pessoa');
    throw new DelegatedAuthError('OAUTH_ACCESS_UNAVAILABLE', undefined, { cause });
  }
  if (!found.ok) throw new DelegatedAuthError(found.reason === 'pausada' ? 'OAUTH_CONNECTION_PAUSED' : 'OAUTH_TOKEN_INVALID');
  await identify(app, request, { tokenId: identity.tokenId, grantId: identity.connectionId, clientId: identity.clientId, scopes: identity.scopes, resource: identity.resource, expiresAt: identity.expiresAt, ...found.person });
  request.log.info({ event: 'function_dispatched', functionKey, connectionId: identity.connectionId, clientId: identity.clientId });
}

/**
 * Confere, nesta chamada, o escopo do token, o perfil da pessoa e os módulos. Rota declarada já passa por aqui; ferramenta do MCP
 * chama para o assunto dela. Falta de escopo leva `requiredScope`.
 */
export async function requireDelegatedScope(request: FastifyRequest, scope: PublicScope, action: DelegatedAction): Promise<void> {
  const principal = request.delegated;
  if (!principal) throw new DelegatedAuthError('OAUTH_TOKEN_REQUIRED');
  const targets = targetsOf(scope, action);
  if (!principal.scopes.includes(scope)) throw new DelegatedAuthError('OAUTH_INSUFFICIENT_SCOPE', scope);
  for (const resource of targets) await requireAccess(request, { resource, action });
  const modules = new Set([API_MODULE, ...targets.map((resource) => MODULE_OF[resource]).filter((id): id is string => id !== undefined)]);
  // Ler não depende de integração pronta (ex.: ver notas sem o emissor conectado), como nas telas.
  const declared = request.routeOptions.config.delegated;
  // R-F7-44: só a API v1 usa a memória de 15 s. Pessoa, vínculo e perfil nunca ficam em memória.
  const gate = declared && 'apiKey' in declared && declared.apiKey ? moduleMemoryOf(request.server) : request.server.workspaceModuleAccess;
  for (const id of modules) await gate.assertEnabled(moduleScope(request, principal), id, { requireExternalReadiness: false });
}

/** Só uma pessoa, com sessão do DZ23, passa. Aprovar, autorizar aplicativo e cadastrar aplicativo usam isto. */
export function requireHumanSession(request: FastifyRequest): void {
  if (request.authKind !== 'sessao' || !request.authenticated || request.delegated) throw new AuthPluginError('AUTH_REQUIRED', 'Entre no DZ23 para continuar.');
}

function moduleScope(request: FastifyRequest, { membershipContext, actor }: DelegatedPrincipal) {
  return { tenantId: membershipContext.tenantId, companyId: membershipContext.companyId!, actorId: actor.id, actorRole: actor.role, requestId: request.id };
}

/** Recursos do escopo em que a ação vale. Escopo e ação que não combinam são defeito de quem declarou. */
function targetsOf(scope: PublicScope, action: DelegatedAction): AccessResource[] {
  const targets = PUBLIC_SCOPES[scope].access.filter(({ actions }) => actions.includes(action)).map(({ resource }) => resource);
  if (!PUBLIC_SCOPES[scope].oauth || !['view', 'create', 'edit'].includes(action) || targets.length === 0) throw new Error(`DELEGATED_ROUTE_ACTION: ${scope} ${action}`);
  return targets;
}

function bearerOf(request: FastifyRequest): string | null {
  return /^Bearer\s+(\S+)\s*$/iu.exec(request.headers.authorization ?? '')?.[1] ?? null;
}

/** O token é de uma empresa só: qualquer outro identificador de empresa ou conta, em qualquer lugar do pedido, é 404. */
function assertOwnCompany(request: FastifyRequest, { membershipContext }: DelegatedPrincipal): void {
  const stack: unknown[] = [request.params, request.query, request.headers, request.body];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item !== 'object' || item === null) continue;
    for (const [key, value] of Object.entries(item)) {
      const name = key.toLowerCase().replace(/[^a-z]/gu, '');
      const own = COMPANY_KEYS.has(name) ? membershipContext.companyId : TENANT_KEYS.has(name) ? membershipContext.tenantId : null;
      if (own === null) stack.push(value);
      else if (value !== undefined && value !== null && [value].flat().some((id) => id !== own)) throw new DelegatedAuthError('OAUTH_RECORD_NOT_FOUND');
    }
  }
}
