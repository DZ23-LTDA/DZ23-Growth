/**
 * F7-FIX-SEG-2 (PEND-193, SEG-K3-8): o arquivo que uma função entregou a uma IA conectada.
 *
 *   GET /api/public/function-files?t=<conteúdo cifrado>     público: quem baixa é o aplicativo, sem sessão; quem autoriza é o link + a conexão AGORA
 *
 * A cada pedido confere de novo, no banco: a conexão (pausada, revogada, função desligada, assistentes desligados na empresa) e a pessoa (bloqueada,
 * fora da empresa, sem as permissões da tela que a função usa, ou sem alcançar o assunto do relatório que está no arquivo). O registro em si ("só os seus") não é relido: por isso o link vale no máximo 5 minutos. Qualquer falha é o mesmo 404. A tela não usa isto: os links dela continuam como são.
 */
import { ROUTE_ACCESS_INVENTORY } from '../access-control/route-access-inventory.js';
import { profileReaches } from '../access-control/route-check-mode.js';
import { checkConnection } from '../connection-permissions/usage.js';
import { runReadOnly } from '../database/read-only.js';
import { PRIVATE_LINK_PATH, fileSourceOf, openLink } from '../function-catalog/private-links.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { PrivateLinkClaims } from '../function-catalog/private-links.js';

export class FunctionFileError extends Error {
  readonly statusCode = 404;
  readonly code = 'FUNCTION_FILE_LINK_INVALID';
  readonly expose = true;

  constructor(cause?: unknown) {
    super('Este link não vale mais. Peça o arquivo de novo.', cause === undefined ? undefined : { cause });
    this.name = 'FunctionFileError';
  }
}

const notFound = {
  description: '404: Link inválido, vencido ou de conexão pausada',
  type: 'object',
  required: ['success', 'error'],
  properties: {
    success: { type: 'boolean', enum: [false] },
    data: { nullable: true },
    error: { type: 'object', required: ['code', 'message'], additionalProperties: true, properties: { code: { type: 'string', enum: ['FUNCTION_FILE_LINK_INVALID'] }, message: { type: 'string' } } },
    requestId: { type: 'string' },
    timestamp: { type: 'string', format: 'date-time' },
  },
} as const;

const schema = {
  tags: ['webhooks'], summary: 'Arquivo entregue a uma IA conectada (público, link cifrado de poucos minutos)',
  description: 'Confere o link e, a cada pedido, a conexão e a pessoa que a autorizou. Conexão pausada ou desligada: o link para de valer na hora. Qualquer falha é o mesmo 404. 30/min por IP.',
  querystring: { type: 'object', properties: { t: { type: 'string' } } },
  response: { 200: { description: 'O arquivo, no tipo dele', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, 404: notFound },
} as const;

/** B2: a mesma decisão que o inventário registra para a rota da função. Com mais de uma permissão, `route-check-mode.ts` diz se basta uma. */
const mayUse = (route: string, userId: string, access: EffectiveAccess): boolean => profileReaches(route, Object.hasOwn(ROUTE_ACCESS_INVENTORY, route) ? ROUTE_ACCESS_INVENTORY[route] : undefined, userId, access);

export async function registerFunctionFileRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.get('JWT_SECRET');

  const allowed = async ({ tenantId, companyId, userId, connectionId, scopes, functionKey, expiresAt, source }: PrivateLinkClaims): Promise<boolean> => {
    const card = app.getFunctionCatalog().get(functionKey);
    if (!card) return false;
    const answer = await app.database.withTenantScope({ tenantId, companyId }, (tx) => checkConnection(tx, { tenantId, companyId, connectionId, tokenScopes: scopes }, card));
    if (answer.status !== 'ok') return false;
    // Como no despacho: o perfil inteiro da pessoa, e não o recorte das permissões da API. As unidades não entram nesta conta.
    const found = await app.oauthServer.principals.personNow({ tenantId, companyId, userId, scopes, connectionId, expiresAt: new Date(expiresAt * 1_000) }, { companyUnits: async () => [] });
    if (!found.ok || !mayUse(card.route, userId, found.person.access)) return false;
    // Arquivo de relatório: também o assunto dele. Link de relatório que não diz qual não vale.
    if (fileSourceOf(card.route, {}) === undefined) return true;
    if (!source) return false;
    const { access, personIsOwner, membershipContext } = found.person;
    return app.reportFiles.mayOpen({ scope: { tenantId, companyId }, actorId: userId, access, businessUnitIds: membershipContext.allowedBusinessUnitIds ?? [], isOwner: personIsOwner }, source);
  };

  app.get(PRIVATE_LINK_PATH, { schema, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex, nofollow').header('X-Content-Type-Options', 'nosniff');
    const { t } = (request.query ?? {}) as { t?: unknown };
    const link = typeof t === 'string' ? openLink(secret, t, new Date()) : null;
    if (!link) throw new FunctionFileError();
    let ok: boolean;
    try {
      ok = await runReadOnly('estrito', () => allowed(link));
    } catch (error) {
      request.log.error({ event: 'function_file_access_unavailable', functionKey: link.functionKey, connectionId: link.connectionId, err: error }, 'não foi possível conferir a conexão do link');
      throw new FunctionFileError(error);
    }
    if (!ok) throw new FunctionFileError();

    const { target } = link;
    if ('url' in target) {
      // Link do próprio sistema: a rota dele monta o arquivo, com as conferências dela.
      const inner = await app.inject({ method: 'GET', url: target.url, remoteAddress: request.ip });
      if (inner.statusCode !== 200) throw new FunctionFileError();
      const disposition = inner.headers['content-disposition'];
      return reply.header('content-type', String(inner.headers['content-type'] ?? 'application/octet-stream')).header('content-disposition', typeof disposition === 'string' ? disposition : 'attachment').send(inner.rawPayload);
    }
    try {
      const file = await app.storage.getObject(target.key);
      return await reply.header('content-type', target.type ?? file.contentType ?? 'application/octet-stream').header('content-disposition', target.disposition ?? 'attachment').send(Buffer.from(file.body));
    } catch (error) {
      request.log.warn({ event: 'function_file_unavailable', functionKey: link.functionKey, err: error }, 'o arquivo do link não pôde ser lido');
      throw new FunctionFileError(error);
    }
  });
}
