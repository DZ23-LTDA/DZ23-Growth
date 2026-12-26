import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { BUYERS_LIMIT, BUYER_SITUATIONS, postgresBuyersToIdentify, readBuyersToIdentify } from '../fiscal/alerts/buyers-to-identify.js';
import { SALES_WITHOUT_DOCUMENT_MAX_LIMIT, postgresSalesWithoutDocument } from '../fiscal/alerts/sales-without-document.js';
import { YEAR_END_FILTERS, YEAR_END_LIMIT, YEAR_END_SITUATIONS, postgresYearEndPending, readYearEndPending } from '../fiscal/alerts/year-end-pending.js';
import { postgresOriginDraftDependencies } from '../fiscal/origins/origin-drafts.js';
import { FiscalManifestationService, MANIFEST_BELL_ALERTS_LIMIT, notConnectedManifestSender, postgresFiscalManifestationBackend } from '../fiscal/received/index.js';
import { productionReleaseGates } from '../fiscal/release-gates/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { postgresFiscalPreviewContext } from './fiscal-preview.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { BuyersToIdentifySource } from '../fiscal/alerts/buyers-to-identify.js';
import type { SalesWithoutDocumentSource } from '../fiscal/alerts/sales-without-document.js';
import type { YearEndPendingSource } from '../fiscal/alerts/year-end-pending.js';
import type { FiscalScope } from '../fiscal/issuance/index.js';
import type { FiscalManifestationBackend } from '../fiscal/received/index.js';

/**
 * F4-PEND-SRV (item 5, I7): fontes do sino que faltavam no servidor.
 *
 *   GET /api/fiscal/v2/alerts/sales-without-document   fiscal: ver            vendas confirmadas sem nota viva: { count, items }
 *                                                                              (primeiras `limit`, padrão 5, até 50; `from` = desde a
 *                                                                              data de emissão da venda). "Só os seus" pelo dono da venda.
 *   GET /api/fiscal/v2/alerts/year-end-pending         fiscal: ver            R27-AVISO (R-27-33): vendas de antes da virada da Reforma ainda sem
 *                                                                              nota: fase, prazo, resumo por situação e a página da lista. "Só os
 *                                                                              seus" pelo dono; unidade como na F5 (só o dono da empresa vê todas).
 *   GET /api/fiscal/v2/alerts/buyers-to-identify       fiscal: ver            R27 (REV-B6, achado 5): clientes com CNPJ e algo em aberto que ninguém disse
 *                                                                              se são particulares ou órgão público. Lista da empresa inteira: "só os
 *                                                                              seus" recebe a lista vazia, com `restricted`.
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
  /** Padrão: Postgres (`app.database`). */
  yearEnd?: YearEndPendingSource;
  /** Padrão: Postgres (`app.database`). */
  buyers?: BuyersToIdentifySource;
  /** Padrão: Postgres (`app.database`), o mesmo backend da manifestação (F4-F2). */
  manifestationBackend?: FiscalManifestationBackend<unknown>;
  clock?: { now(): Date };
};

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const salesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(SALES_WITHOUT_DOCUMENT_MAX_LIMIT).optional(),
  from: DATE.optional(),
}).strict();
const yearEndQuery = z.object({
  situation: z.enum(YEAR_END_FILTERS).optional(),
  limit: z.coerce.number().int().min(1).max(YEAR_END_LIMIT.max).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
}).strict();
const buyersQuery = z.object({
  limit: z.coerce.number().int().min(1).max(BUYERS_LIMIT.max).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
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

const CENTS = { type: 'integer', description: 'Centavos inteiros' } as const;
const DAY = { type: 'string', format: 'date' } as const;
const yearEndSum = { type: 'object', required: ['count', 'cents'], properties: { count: { type: 'integer', minimum: 0 }, cents: CENTS } } as const;
const yearEndItem = {
  type: 'object', required: ['saleId', 'number', 'origin', 'factDate', 'totalCents', 'missingCents', 'partyName', 'situation', 'missing'],
  properties: {
    saleId: { type: 'string', format: 'uuid' }, number: { type: 'string' },
    origin: { type: 'string', description: 'Origem gravada na venda (manual, pdv, contrato, ordem_servico...)' },
    factDate: { ...DAY, description: 'Data da venda; no contrato, o 1º dia da competência' }, totalCents: CENTS,
    missingCents: { type: 'integer', description: 'A parte da venda sem nota, em centavos inteiros' },
    partyName: { type: 'string', nullable: true, description: 'null quando o cliente foi anonimizado' },
    situation: { type: 'string', enum: [...YEAR_END_SITUATIONS] }, missing: { type: 'array', items: { type: 'string', enum: ['produto', 'servico'] } },
  },
} as const;
const yearEndData = {
  type: 'object',
  required: ['from', 'startsOn', 'deadline', 'showFrom', 'today', 'phase', 'issuesNotes', 'notify', 'pending', 'summary', 'situation', 'total', 'limit', 'offset', 'items'],
  properties: {
    from: DAY, startsOn: { ...DAY, description: 'O dia da virada' }, deadline: { ...DAY, description: 'Último dia para emitir' },
    showFrom: { ...DAY, description: 'Primeiro dia do aviso no sino' }, today: { ...DAY, description: 'Hoje no fuso da empresa' },
    phase: { type: 'string', enum: ['antes_da_virada', 'travada', 'liberada'] },
    issuesNotes: { type: 'boolean', description: 'A empresa tem perfil fiscal' }, notify: { type: 'boolean', description: 'O sino e a faixa devem avisar agora' },
    pending: yearEndSum,
    summary: { type: 'object', required: [...YEAR_END_SITUATIONS], properties: Object.fromEntries(YEAR_END_SITUATIONS.map((situation) => [situation, yearEndSum])) },
    situation: { type: 'string', enum: [...YEAR_END_FILTERS] }, total: { type: 'integer', minimum: 0, description: 'Vendas da situação pedida' },
    limit: { type: 'integer' }, offset: { type: 'integer' }, items: { type: 'array', items: yearEndItem },
  },
} as const;

const COUNT = { type: 'integer', minimum: 0 } as const;
const buyersData = {
  type: 'object',
  required: ['startsOn', 'today', 'started', 'notify', 'restricted', 'unanswered', 'publicBodies', 'total', 'limit', 'offset', 'items'],
  properties: {
    startsOn: { ...DAY, description: 'O dia da virada' }, today: { ...DAY, description: 'Hoje no fuso da empresa' }, started: { type: 'boolean', description: 'A virada já passou' },
    notify: { type: 'boolean', description: 'O sino e a faixa devem avisar agora' }, restricted: { type: 'boolean', description: 'A pessoa só vê os próprios registros: a lista vem vazia' },
    unanswered: { ...COUNT, description: 'Sem resposta sobre o tipo de comprador' }, publicBodies: { ...COUNT, description: 'Órgãos públicos com algo em aberto' }, total: COUNT, limit: COUNT, offset: COUNT,
    items: {
      type: 'array',
      items: {
        type: 'object', required: ['partyId', 'name', 'situation', 'contracts', 'quotes', 'serviceOrders', 'waitingCharges'],
        properties: { partyId: { type: 'string', format: 'uuid' }, name: { type: 'string' }, situation: { type: 'string', enum: [...BUYER_SITUATIONS] },
          contracts: { ...COUNT, description: 'Contratos ativos ou suspensos' }, quotes: { ...COUNT, description: 'Orçamentos e pedidos em aberto' }, serviceOrders: { ...COUNT, description: 'Ordens de serviço não faturadas' },
          waitingCharges: { type: 'array', description: 'Uma por contrato com cobrança parada à espera da resposta; a mais antiga. Para escolher outro vencimento: POST /api/sales/contracts/:id/waiting-charge/due-date', items: {
            type: 'object', required: ['contractId', 'contractNumber', 'competence', 'originalDueDate', 'dueDate'],
            properties: { contractId: { type: 'string', format: 'uuid' }, contractNumber: { type: 'integer' }, competence: { type: 'string', description: 'AAAA-MM' }, originalDueDate: { type: 'string', format: 'date' },
              dueDate: { type: 'string', format: 'date', description: 'O vencimento com que a cobrança sai se a resposta for dada hoje' } },
          } } },
      },
    },
  },
} as const;

const schemas = {
  salesWithoutDocument: {
    tags, security, summary: 'Vendas confirmadas sem nota fiscal viva (aviso do sino)',
    description: `Filtros: limit (1 a ${SALES_WITHOUT_DOCUMENT_MAX_LIMIT}, padrão 5) e from (data de emissão da venda, AAAA-MM-DD). Devolve { count (todas), `
      + 'items [{ saleId, number, issueDate, totalCents, partyName (null se anonimizado), ownerId }] }. Nota viva = de origem venda em rascunho, envio, '
      + 'processamento, autorizada, cancelamento pendente, situação incerta ou contingência. Exige notas fiscais: ver ("só os seus" pelo dono da venda).',
    response: { 200: ok('{ count, items }'), 400: E400, 401: E401, 403: E403 },
  },
  yearEndPending: {
    tags, security, summary: 'Vendas de antes da virada da Reforma ainda sem nota (sino e lista de notas)',
    description: 'Vendas confirmadas (inclusive do caixa, de ordem de serviço cobrada e de contrato cobrado) com data de antes da virada e sem nota autorizada que valha. '
      + `Filtros: situation (${YEAR_END_FILTERS.join(', ')}; padrão pendentes = sem_nota, rejeitada e nota_de_teste), limit (1 a ${YEAR_END_LIMIT.max}, padrão ${YEAR_END_LIMIT.default}) e offset. `
      + 'Devolve { phase (antes_da_virada, travada ou liberada), today (no fuso da empresa), from, startsOn, deadline, showFrom, issuesNotes, notify, pending { count, cents }, '
      + 'summary por situação, situation, total, limit, offset, items [{ saleId, number, origin, factDate, totalCents, missingCents, partyName, situation, missing }] }. '
      + 'Valores em centavos inteiros. Exige notas fiscais: ver ("só os seus" pelo dono da venda; unidade: só as da pessoa).',
    querystring: {
      type: 'object',
      properties: {
        situation: { type: 'string', enum: [...YEAR_END_FILTERS], default: 'pendentes' },
        limit: { type: 'integer', minimum: 1, maximum: YEAR_END_LIMIT.max, default: YEAR_END_LIMIT.default },
        offset: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 },
      },
    },
    response: { 200: { ...ok('{ phase, today, deadline, notify, pending, summary, total, items }'), required: ['success', 'data'], properties: { success: { type: 'boolean', enum: [true] }, data: yearEndData } }, 400: E400, 401: E401, 403: E403 },
  },
  buyersToIdentify: {
    tags, security, summary: 'Clientes que precisam dizer se são órgão público antes da virada (aviso do sino)',
    description: 'Clientes com CNPJ, sem a resposta "particular" no cadastro, que têm contrato, orçamento, pedido ou ordem de serviço em aberto. Quem tem contrato vem antes. '
      + `Filtros: limit (1 a ${BUYERS_LIMIT.max}, padrão ${BUYERS_LIMIT.default}) e offset. A resposta fica no cadastro do cliente (PATCH /api/parties/:id, buyerType). `
      + 'Empresa que não cobra CBS e IBS (guia única, MEI) ou sem configuração fiscal recebe a lista vazia. Exige notas fiscais: ver; "só os seus" recebe a lista vazia com restricted.',
    querystring: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: BUYERS_LIMIT.max, default: BUYERS_LIMIT.default }, offset: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } },
    },
    response: { 200: { ...ok('{ notify, unanswered, publicBodies, total, items }'), required: ['success', 'data'], properties: { success: { type: 'boolean', enum: [true] }, data: buyersData } }, 400: E400, 401: E401, 403: E403 },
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
  const clock = dependencies.clock ?? { now: () => new Date() };
  const yearEnd = { source: dependencies.yearEnd ?? postgresYearEndPending(app.database), gates: productionReleaseGates, clock };
  const buyers = { source: dependencies.buyers ?? postgresBuyersToIdentify(app.database, {
    headOffice: (scope) => postgresOriginDraftDependencies(app.database, clock).headOffice(scope),
    profileAt: (scope, establishmentId, on, asOf) => postgresFiscalPreviewContext(app, clock).profileAt(scope, establishmentId, on, asOf),
  }, clock), gates: productionReleaseGates, clock };
  const manifestation = new FiscalManifestationService({
    backend: dependencies.manifestationBackend ?? (postgresFiscalManifestationBackend(app.database) as FiscalManifestationBackend<unknown>),
    sender: notConnectedManifestSender,
    clock,
    logger: { error: (payload, message) => app.log.error(payload, message), warn: (payload, message) => app.log.warn(payload, message) },
  });

  app.get('/api/fiscal/v2/alerts/sales-without-document', { schema: schemas.salesWithoutDocument, preValidation: viewFirst('fiscal') }, async (request) => {
    const session = sessionOf(request);
    const query = salesQuery.parse(request.query ?? {});
    const owner = (await ownOnly(request)) ? session.actorId : undefined;
    return successResponse(await sales.list(session.scope, {
      limit: query.limit ?? 5, ...(query.from ? { from: query.from } : {}), ...(owner === undefined ? {} : { owner }),
    }), request.id);
  });

  app.get('/api/fiscal/v2/alerts/year-end-pending', { schema: schemas.yearEndPending, preValidation: viewFirst('fiscal') }, async (request) => {
    const session = sessionOf(request);
    const query = yearEndQuery.parse(request.query ?? {});
    const access = await request.server.access.forRequest(request);
    return successResponse(await readYearEndPending(yearEnd, session.scope, {
      owner: (await ownOnly(request)) ? session.actorId : null,
      businessUnitIds: access.isOwner ? null : request.membershipContext?.allowedBusinessUnitIds ?? [],
      situation: query.situation ?? 'pendentes', limit: query.limit ?? YEAR_END_LIMIT.default, offset: query.offset ?? 0,
    }), request.id);
  });

  app.get('/api/fiscal/v2/alerts/buyers-to-identify', { schema: schemas.buyersToIdentify, preValidation: viewFirst('fiscal') }, async (request) => {
    const session = sessionOf(request);
    const query = buyersQuery.parse(request.query ?? {});
    return successResponse(await readBuyersToIdentify(buyers, session.scope, { limit: query.limit ?? BUYERS_LIMIT.default, offset: query.offset ?? 0, restricted: await ownOnly(request) }), request.id);
  });

  app.get('/api/fiscal/v2/received/alerts', { schema: schemas.receivedAlerts, preValidation: viewFirst('fiscal_received') }, async (request) => {
    const session = sessionOf(request);
    const query = alertsQuery.parse(request.query ?? {});
    return successResponse(await manifestation.bellAlerts(session.scope, { limit: query.limit ?? MANIFEST_BELL_ALERTS_LIMIT.default }), request.id);
  });
}
