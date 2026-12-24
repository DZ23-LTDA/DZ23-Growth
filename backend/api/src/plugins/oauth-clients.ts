/**
 * F7-B3 (R-F7-06 e R-F7-18): cadastro manual de aplicativo, para quem não tem documento próprio (CIMD).
 *
 *   GET    /api/oauth/clients        aplicativos que a empresa conhece (cadastrados e os que alguém já autorizou)
 *   POST   /api/oauth/clients        cadastra; o segredo aparece só nesta resposta e fica guardado só como SHA-256
 *   DELETE /api/oauth/clients/:id    desativa e derruba, na hora, as autorizações dele
 *
 * Só dono ou administrador (o mesmo papel de `integration-connections`) que também pode editar as configurações, conferido antes do
 * corpo. A trilha (`oauth_audit_events`) é gravada na mesma transação.
 *
 * Junção: `app.ts` registra depois de `registerOAuthServerRoutes`.
 */
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { errorResponse, successResponse } from '../core/responses.js';
import { requireAuthentication } from '../security/index.js';
import { requireHumanSession } from './delegated-auth.js';
import { documentBody, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseService } from '../database/index.js';
import type { OAuthClientRecord, OAuthScope } from '../oauth-server/types.js';

export interface OAuthClientPluginDependencies {
  /** Padrão: Postgres. */
  list?: (scope: OAuthScope) => Promise<ListedClient[]>;
}

type ListedClient = Pick<OAuthClientRecord, 'id' | 'kind' | 'clientId' | 'name' | 'redirectUris' | 'secretHash' | 'disabledAt' | 'createdBy' | 'createdAt'>;

class OAuthClientAdminError extends Error {
  readonly statusCode = 403;
  readonly code = 'OAUTH_CLIENT_ADMIN_REQUIRED';

  constructor() {
    super('Só o dono ou um administrador da empresa pode fazer isto.');
    this.name = 'OAuthClientAdminError';
  }
}

const createBody = z.object({ name: z.string().trim().min(1).max(120), redirectUris: z.array(z.string().max(2048)).min(1).max(20), confidential: z.boolean() }).strict();
const docs = (summary: string, description: string) => ({ tags: ['OAuth'], security: [{ bearerAuth: [] }], summary, description });
const limit = { rateLimit: { max: 20, timeWindow: '1 minute' } };

/** Pessoa na tela, dona ou administradora, e com permissão de editar as configurações. */
export async function requireOAuthAdmin(request: FastifyRequest): Promise<OAuthScope & { actorId: string }> {
  requireHumanSession(request);
  const { id: actorId } = requireAuthentication(request);
  const { tenantId, companyId, tenantRole, companyRole } = request.membershipContext ?? {};
  const admin = companyRole === 'company_owner' || companyRole === 'company_admin' || tenantRole === 'tenant_owner' || tenantRole === 'tenant_admin' || tenantRole === 'platform_owner';
  if (!tenantId || !companyId || !admin) throw new OAuthClientAdminError();
  await requireAccess(request, { resource: 'settings', action: 'edit' });
  return { tenantId, companyId, actorId };
}

export async function registerOAuthClientRoutes(app: FastifyInstance, dependencies: OAuthClientPluginDependencies = {}): Promise<void> {
  const list = dependencies.list ?? ((scope: OAuthScope) => listClients(app.database, scope));
  const preValidation = async (request: FastifyRequest): Promise<void> => { await requireOAuthAdmin(request); };

  app.get('/api/oauth/clients', { preValidation, schema: { ...docs('Aplicativos da empresa', 'Nome, endereços de retorno e se está ativo. Nunca devolve o segredo nem o resumo dele.'), ...semFiltros() } }, async (request) =>
    successResponse((await list(await requireOAuthAdmin(request))).map(serialize), request.id));

  app.post('/api/oauth/clients', { preValidation, config: limit, schema: { ...docs('Cadastra um aplicativo', 'Corpo { name, redirectUris (https, ou http no próprio computador), confidential }. Com confidential, a resposta traz clientSecret, mostrado só desta vez.'), ...documentBody(createBody) } }, async (request, reply) => {
    const scope = await requireOAuthAdmin(request);
    const created = await app.oauthServer.service.registerClient({ ...scope, ...createBody.parse(request.body), requestId: randomUUID() });
    return reply.code(201).send(successResponse({ client: serialize(created.client), ...(created.clientSecret ? { clientSecret: created.clientSecret } : {}) }, request.id));
  });

  app.delete('/api/oauth/clients/:id', { preValidation, config: limit, schema: docs('Desativa um aplicativo', 'Derruba na hora todas as autorizações dele nesta empresa. Não volta: cadastre outro.') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!await app.oauthServer.service.disableClient({ ...await requireOAuthAdmin(request), id, requestId: randomUUID() })) {
      return reply.code(404).send(errorResponse({ code: 'OAUTH_RECORD_NOT_FOUND', message: 'Registro não encontrado.', requestId: request.id }));
    }
    return successResponse({ id, disabled: true }, request.id);
  });
}

function serialize(client: ListedClient) {
  return {
    id: client.id, kind: client.kind, clientId: client.clientId, name: client.name, redirectUris: client.redirectUris, hasSecret: client.secretHash !== null,
    disabledAt: client.disabledAt, createdBy: client.createdBy, createdAt: client.createdAt,
  };
}

async function listClients(database: Pick<DatabaseService, 'withTenantScope'>, scope: OAuthScope): Promise<ListedClient[]> {
  return database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT id::text AS id, kind, client_id, name, redirect_uris, secret_hash IS NOT NULL AS has_secret, disabled_at, created_by, created_at
      FROM public.oauth_clients WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} ORDER BY created_at DESC, id LIMIT 200`);
    return rows.map((row) => ({
      id: String(row.id), kind: row.kind === 'cimd' ? 'cimd' as const : 'cadastrado' as const, clientId: String(row.client_id), name: String(row.name), redirectUris: Array.isArray(row.redirect_uris) ? row.redirect_uris.map(String) : [],
      // O resumo nem sai do banco: aqui só interessa se existe.
      secretHash: row.has_secret === true ? 'existe' : null, disabledAt: row.disabled_at ? new Date(String(row.disabled_at)) : null, createdBy: String(row.created_by), createdAt: new Date(String(row.created_at)),
    }));
  });
}
