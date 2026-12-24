import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { SALES_WITHOUT_DOCUMENT_MAX_LIMIT, postgresSalesWithoutDocument } from '../fiscal/alerts/sales-without-document.js';
import { FiscalManifestationService, MANIFEST_BELL_ALERTS_LIMIT, notConnectedManifestSender, postgresFiscalManifestationBackend } from '../fiscal/received/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { SalesWithoutDocumentSource } from '../fiscal/alerts/sales-without-document.js';
import type { FiscalScope } from '../fiscal/issuance/index.js';
import type { FiscalManifestationBackend } from '../fiscal/received/index.js';

/**
 * F4-PEND-SRV (item 5, I7): fontes do sino que faltavam no servidor.
 *
 *   GET /api/fiscal/v2/alerts/sales-without-document   fiscal: ver            vendas confirmadas sem nota viva: { count, items }
 *                                                                              (primeiras `limit`, padrão 5, até 50; `from` = desde a
 *                                                                              data de emissão da venda). "Só os seus" pelo dono da venda.
 *   GET /api/fiscal/v2/received/alerts                 notas recebidas: ver   alertas de manifestação gravados pela rotina
 *                                                                              `prazos-manifestacao` (7, 3 e 1 dia do prazo, uma vez cada):
 *                                                                              { count, alerts } — só os acionáveis (FIX-O8 item 2: nota
 *                                                                              ainda a manifestar e prazo não vencido no fuso do
 *                                                                              estabelecimento, pelo relógio injetado), mais urgente primeiro,
 *                                                                              `limit` 1 a 200 (padrão 50)
 *
 * A pendência da emissão automática já tem rota (`GET /api/fiscal/v2/auto-issue/pendings`, `{ items, count, restricted }`;
 * `count` = total com os mesmos filtros, desde o FIX-O9): o sino usa aquela. O certificado vencendo vem de `GET /api/fiscal/v2/certificates/:establishmentId` (`expiryAlerts`).
 *
 * Ordem (padrão F2/F3/F4): sessão (401) → empresa da sessão → RBAC `workspace:data:read` → perfil (403 ACCESS_*) — tudo no
 * `preValidation` — → zod estrito (400) → leitura no escopo da empresa (RLS). Só leitura: nada vai para a trilha. Este arquivo
 * só CHAMA o serviço da manifestação (F4-F2); não muda o módulo das recebidas. Inventário: fragmento `f4-sino-fiscal`.
 */
export type FiscalBellPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  sales?: SalesWithoutDocumentSource;
  /** Padrão: Postgres (`app.database`), o mesmo backend da manifestação (F4-F2). */
  manifestationBackend?: FiscalManifestationBackend<unknown>;
  clock?: { now(): Date };
};

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const salesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(SALES_WITHOUT_DOCUMENT_MAX_LIMIT).optional(),
  from: DATE.optional(),
}).strict();
const alertsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MANIFEST_BELL_ALERTS_LIMIT.max).optional(),
}).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Filtro fora do formato');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a leitura (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  salesWithoutDocument: {
    tags, security, summary: 'Vendas confirmadas sem nota fiscal viva (aviso do sino)',
    description: `Filtros: limit (1 a ${SALES_WITHOUT_DOCUMENT_MAX_LIMIT}, padrão 5) e from (data de emissão da venda, AAAA-MM-DD). Devolve { count (todas), `
      + 'items [{ saleId, number, issueDate, totalCents, partyName (null se anonimizado), ownerId }] }. Nota viva = de origem venda em rascunho, envio, '
      + 'processamento, autorizada, cancelamento pendente, situação incerta ou contingência. Exige notas fiscais: ver ("só os seus" pelo dono da venda).',
    response: { 200: ok('{ count, items }'), 400: E400, 401: E401, 403: E403 },
  },
  receivedAlerts: {
    tags, security, summary: 'Alertas de manifestação das notas recebidas (aviso do sino)',
    description: `Alertas gravados pela rotina de prazos (7, 3 e 1 dia antes do prazo da manifestação conclusiva, uma vez cada), só os ACIONÁVEIS: `
      + 'NF-e autorizada ainda sem manifestação conclusiva (sem manifestação ou só ciência) e prazo não vencido na data civil de hoje no fuso do '
      + 'estabelecimento. Ordem: prazo mais próximo, menor limiar (mais urgente), mais recente. Filtro: limit (1 a '
      + `${MANIFEST_BELL_ALERTS_LIMIT.max}, padrão ${MANIFEST_BELL_ALERTS_LIMIT.default}). Devolve { count (total dos acionáveis), alerts [{ id, receivedId, thresholdDays, `
      + 'dueDate, createdAt, title, accessKey, issuerName }] (os primeiros limit) }. Exige notas recebidas: ver.',
    response: { 200: ok('{ count, alerts }'), 400: E400, 401: E401, 403: E403 },
  },
} as const;

function sessionOf(request: FastifyRequest): { scope: FiscalScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const viewFirst = (resource: Extract<AccessResource, 'fiscal' | 'fiscal_received'>) => async (request: FastifyRequest) => {
  sessionOf(request);
  // F4-H6: alertas das recebidas são da empresa inteira — "só os seus" não vê (403 ACCESS_OWN_ONLY).
  if (resource === 'fiscal_received') await requireCompanyWideAccess(request, { resource, action: 'view' });
  else await requireAccess(request, { resource, action: 'view' });
};

/**
 * "Só os seus" (a mesma regra das notas da venda, `sales-fiscal.ts`): `fiscal` ver só dos seus, ou `sales` ver só dos seus.
 * O dono nunca. Sessão sem empresa: true (falha fechada); outro erro propaga.
 */
async function ownOnly(request: FastifyRequest): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action: 'view' }).allowed) return true;
    const restricted = (resource: AccessResource, action: AccessAction) => {
      const grants = access.grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
      return grants.length > 0 && grants.every((grant) => grant.ownOnly === true);
    };
    return restricted('fiscal', 'view') || restricted('sales', 'view');
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

export async function registerFiscalBellRoutes(app: FastifyInstance, dependencies: FiscalBellPluginDependencies = {}): Promise<void> {
  const sales = dependencies.sales ?? postgresSalesWithoutDocument(app.database);
  const manifestation = new FiscalManifestationService({
    backend: dependencies.manifestationBackend ?? (postgresFiscalManifestationBackend(app.database) as FiscalManifestationBackend<unknown>),
    sender: notConnectedManifestSender,
    clock: dependencies.clock ?? { now: () => new Date() },
    logger: { error: (payload, message) => app.log.error(payload, message), warn: (payload, message) => app.log.warn(payload, message) },
  });

  app.get('/api/fiscal/v2/alerts/sales-without-document', { schema: { ...schemas.salesWithoutDocument, ...documentQuery(salesQuery) }, preValidation: viewFirst('fiscal') }, async (request) => {
    const session = sessionOf(request);
    const query = salesQuery.parse(request.query ?? {});
    const owner = (await ownOnly(request)) ? session.actorId : undefined;
    return successResponse(await sales.list(session.scope, {
      limit: query.limit ?? 5, ...(query.from ? { from: query.from } : {}), ...(owner === undefined ? {} : { owner }),
    }), request.id);
  });

  app.get('/api/fiscal/v2/received/alerts', { schema: { ...schemas.receivedAlerts, ...documentQuery(alertsQuery) }, preValidation: viewFirst('fiscal_received') }, async (request) => {
    const session = sessionOf(request);
    const query = alertsQuery.parse(request.query ?? {});
    return successResponse(await manifestation.bellAlerts(session.scope, { limit: query.limit ?? MANIFEST_BELL_ALERTS_LIMIT.default }), request.id);
  });
}
