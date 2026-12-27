import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { FiscalAccountingRecorder } from '../accounting-events/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../fiscal/archive/index.js';
import { FISCAL_ENVIRONMENTS, MANIFEST_KINDS } from '../fiscal/providers/index.js';
import {
  FISCAL_MANIFESTATION_ERROR_CODES,
  FISCAL_RECEIVED_ERROR_CODES,
  FiscalManifestationService,
  FiscalReceivedError,
  FiscalReceivedService,
  RECEIVED_DOWNLOAD_TTL,
  RECEIVED_LIST_MAX_LIMIT,
  RECEIVED_MANIFESTATION_STATUSES,
  RECEIVED_MODELS,
  RECEIVED_PROVIDER_STATUSES,
  fiscalManifestationErrorStatus,
  fiscalReceivedErrorStatus,
  notConnectedManifestSender,
  notConnectedReceivedSource,
  postgresFiscalManifestationBackend,
  postgresFiscalReceivedBackend,
  routerManifestSender,
} from '../fiscal/received/index.js';
import { PostgresTaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FiscalEventQueue } from '../fiscal/events/event-sends.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { FiscalAccountingPort } from '../accounting-events/index.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalArchiveBackend, FiscalArchiveStorage } from '../fiscal/archive/index.js';
import type { FiscalProviderResolver } from '../fiscal/issuance/fiscal-document.types.js';
import type {
  FiscalManifestationBackend,
  FiscalReceivedBackend,
  ReceivedActorContext,
  ReceivedArchiveWriter,
  ReceivedListQuery,
  ReceivedManifestSender,
  ReceivedScope,
  ReceivedSource,
} from '../fiscal/received/index.js';

/**
 * F4-F1: notas recebidas (distribuição DF-e pelo `open_notas_br`), recurso `fiscal_received`.
 *
 *   GET  /api/fiscal/v2/received           ver     filtros (estabelecimento, modelo, situação, manifestação, emissão, busca)
 *                                                  e contadores "a manifestar" e "vence em 7 dias"
 *   GET  /api/fiscal/v2/received/:id       ver     detalhe + arquivos guardados (metadados, sem conteúdo)
 *   POST /api/fiscal/v2/received/capture   editar  captura agora pelo cursor do estabelecimento; intervalo mínimo da
 *                                                  fonte → 429 com Retry-After; nunca manifesta
 *   GET  /api/fiscal/v2/received/capture-targets   editar  FIX-O13: estabelecimentos ativos que a captura consulta
 * F4-F2 (manifestação do destinatário, REQ-F4-013):
 *   GET  /api/fiscal/v2/received/:id/manifestation/preview?kind=   editar  prévia: prazo com fonte, sequência, previewHash
 *   POST /api/fiscal/v2/received/:id/manifestation                 editar  manifesta (confirmação vinculada à prévia; 202 incerta)
 *   GET  /api/fiscal/v2/received/:id/manifestations                ver     histórico com protocolo e XML do evento
 *   GET  /api/fiscal/v2/received/:id/downloads/:fileId        ver     link curto do XML guardado (pendência da F1)
 *   GET  /api/fiscal/v2/received/settings/:establishmentId         fiscal_setup: ver      ciência automática (padrão desligada)
 *   PUT  /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge   fiscal_setup: aprovar (PEND-34)
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa da sessão → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) —
 * tudo no `preValidation` — → zod (400) → serviço (RLS da empresa) com a trilha `fiscal_received.*` na mesma transação.
 * Substitui, sem remover ainda, a importação antiga por chave (`public-fiscal-focus.ts`, L1). Inventário: fragmento
 * `f4-notas-recebidas`. Junção: `app.ts` chama `registerFiscalReceivedRoutes(app, { source })` depois de
 * `registerAccessControl`, de `registerAuditTrailRoutes` e do armazenamento (`app.storage`).
 */
export type FiscalReceivedPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: FiscalReceivedBackend<unknown>;
  /** Padrão: arquivo fiscal da G1 no Postgres com `app.storage` e a porta dos recebidos. */
  archive?: ReceivedArchiveWriter<unknown>;
  storage?: FiscalArchiveStorage;
  /** Padrão: desligada (503) até a junção passar `routerReceivedSource(app.fiscalProviders.router, createOpenNotasReceivedClient(env))`. */
  source?: ReceivedSource;
  clock?: { now(): Date };
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, a captura é recusada (503). */
  audit?: AuditSink;
  /** F4-F2: manifestação. Padrão: Postgres (`app.database`). */
  manifestationBackend?: FiscalManifestationBackend<unknown>;
  /** F4-F2: emissor da manifestação. Padrão: o roteador da D5 (`app.fiscalProviders.router`); sem ele, desligado. */
  manifestSender?: ReceivedManifestSender;
  /** F4-H3: AccountingEvent da recebida registrada (XML completo). Padrão: o gravador do Postgres; a junção passa o MESMO da emissão. */
  accounting?: Pick<FiscalAccountingPort, 'onReceivedRegistered'>;
  /** F7-FILA-EXTERNA: a fila do que sai. Com o Postgres, o `app.ts` sempre passa. */
  queue?: FiscalEventQueue<unknown>;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: ReceivedScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const HASH = z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash da prévia (64 caracteres hexadecimais).');
const idParams = z.object({ id: UUID }).strict();
const fileParams = z.object({ id: UUID, fileId: UUID }).strict();
const establishmentParams = z.object({ establishmentId: UUID }).strict();
const emptyQuery = z.object({}).strict();
const captureBody = z.object({ establishmentId: UUID }).strict();
const previewQuery = z.object({ kind: z.enum(MANIFEST_KINDS) }).strict();
const manifestBody = z.object({
  kind: z.enum(MANIFEST_KINDS),
  justification: z.string().max(1000).optional(),
  previewHash: HASH,
  idempotencyKey: z.string().min(16).max(128),
}).strict();
const downloadQuery = z.object({ ttlSeconds: z.coerce.number().int().min(1).max(RECEIVED_DOWNLOAD_TTL.max).optional() }).strict();
const autoAcknowledgeBody = z.object({ enabled: z.boolean(), previewHash: HASH }).strict();
const listQuery = z.object({
  establishmentId: UUID.optional(),
  model: z.enum(RECEIVED_MODELS).optional(),
  status: z.enum(RECEIVED_PROVIDER_STATUSES).optional(),
  manifestation: z.enum(['a_manifestar', 'vence_7_dias', ...RECEIVED_MANIFESTATION_STATUSES]).optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  search: z.string().trim().min(2).max(60).optional(),
  // F4-SRV-TELAS (F): só com XML completo guardado (true) ou só sem (false).
  hasXml: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  // F4-F3: "sem conta a pagar" (sem) ou só as já lançadas (com).
  payable: z.enum(['com', 'sem']).optional(),
  // FIX-O7 (G-05): `providerStatus` é o mesmo filtro de `status` (nome do contrato da tela de Compras); os dois, só iguais.
  providerStatus: z.enum(RECEIVED_PROVIDER_STATUSES).optional(),
  // FIX-O7 (G-05): só as notas ainda sem entrada de estoque (nao) ou só as que já tiveram (sim).
  entered: z.enum(['sim', 'nao']).optional(),
  limit: z.coerce.number().int().min(1).max(RECEIVED_LIST_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
}).strict().refine((query) => query.status === undefined || query.providerStatus === undefined || query.status === query.providerStatus, {
  message: 'Use status ou providerStatus (o mesmo filtro), não os dois com valores diferentes.', path: ['providerStatus'],
});
// FIX-CODEX-O6 (D1): environment = só este ambiente (sem ele, o mais real com recebida; a soma nunca mistura ambientes).
const supplierQuery = z.object({ establishmentId: UUID.optional(), from: DATE.optional(), to: DATE.optional(), environment: z.enum(FISCAL_ENVIRONMENTS).optional() }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => [
  ...FISCAL_RECEIVED_ERROR_CODES.filter((code) => fiscalReceivedErrorStatus(code) === status),
  ...FISCAL_MANIFESTATION_ERROR_CODES.filter((code) => fiscalManifestationErrorStatus(code) === status),
];
const common = {
  200: { description: 'Dados', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (id, filtro ou corpo fora do formato)'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite esta ação nas notas recebidas (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
  404: errorEnvelope(404, codesWith(404), 'Nota recebida ou estabelecimento não encontrado nesta empresa'),
} as const;
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  list: {
    tags, security, summary: 'Lista as notas recebidas',
    description: 'Filtros: establishmentId, model (nfe, cte, nfse_nacional), status, manifestation (a_manifestar, vence_7_dias ou o tipo), from, to (emissão), '
      + `search (chave, CNPJ ou nome do emitente), hasXml (true/false), payable (com/sem conta a pagar lançada), providerStatus (o mesmo filtro de status), `
      + `entered (sim/nao: já teve ou ainda não teve entrada de estoque pela nota), limit (até ${RECEIVED_LIST_MAX_LIMIT}), offset; total = quantas no filtro. Cada nota traz reformTaxes `
      + '{ status (lido, sem_destaque, nao_lido), ibsCents, cbsCents } lido do XML guardado. Contadores: toManifest, dueIn7Days. Exige notas recebidas: ver.',
    response: common,
  },
  suppliers: {
    tags, security, summary: 'IBS e CBS das notas recebidas por fornecedor (informativo)',
    description: 'Filtros: from, to (emissão), establishmentId, environment (simulacao, homologacao ou producao). Soma de UM ambiente só: environment '
      + '(o pedido, ou o mais real com recebida nos filtros: producao > homologacao > simulacao; null = nenhuma) e otherEnvironments (os que ficaram fora). Soma por CNPJ do emitente só das recebidas autorizadas com XML guardado: documentos, valor, '
      + 'IBS e CBS lidos do XML (centavos) e quantas ainda não foram lidas. informative = true: o crédito depende da apuração. Exige notas recebidas: ver.',
    response: common,
  },
  get: {
    tags, security, summary: 'Nota recebida', description: 'Detalhe com os arquivos guardados (XML completo, sem conteúdo). Exige notas recebidas: ver.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: common,
  },
  capture: {
    tags, security, summary: 'Captura agora as notas recebidas do estabelecimento',
    description: 'Corpo { establishmentId }. Busca pelo cursor do estabelecimento no emissor fiscal (open_notas_br), grava sem duplicar e guarda o XML completo '
      + 'disponível. Respeita o intervalo mínimo da fonte (429 com Retry-After). Nunca manifesta. Exige notas recebidas: editar.',
    response: {
      ...common,
      429: errorEnvelope(429, codesWith(429), 'A fonte pediu para esperar o intervalo mínimo antes de consultar de novo'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Emissor ou trilha fora do ar; nada foi gravado'),
    },
  },
  captureTargets: {
    tags, security, summary: 'Estabelecimentos que "Buscar agora" consulta',
    description: 'FIX-O13: os estabelecimentos ativos da empresa (id, CNPJ e se é a matriz) para a captura das notas recebidas, para quem manifesta '
      + 'sem ver as configurações fiscais (o comprador). Nada de configuração. Exige notas recebidas: editar.',
    response: common,
  },
  manifestationPreview: {
    tags, security, summary: 'Prévia da manifestação do destinatário',
    description: 'Query { kind: ciencia | confirmacao | desconhecimento | nao_realizada }. Mostra se cabe, o evento (210210/210200/210220/210240), a sequência, '
      + 'o prazo com a fonte oficial (Ajuste SINIEF 07/05 cl. 15-C; NT 2020.001) e o previewHash da confirmação. Exige notas recebidas: editar.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: common,
  },
  manifest: {
    tags, security, summary: 'Manifesta o destinatário (com prévia e confirmação)',
    description: 'Corpo { kind, justification? (só operação não realizada, 15–255), previewHash, idempotencyKey }. "Registrado" só com o protocolo do evento; '
      + 'situação incerta → 202 (a nota não muda; repita com a mesma chave); fora do prazo → 409 com o prazo e a fonte; recusa → 422; '
      + 'não chegou ao emissor → 503. Conclusiva só por pessoa. Exige notas recebidas: editar.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: {
      ...common,
      202: { description: 'Situação incerta: o emissor ainda não devolveu a prova do evento', type: 'object', additionalProperties: true },
      409: errorEnvelope(409, codesWith(409), 'A manifestação não cabe agora (prazo, sequência, já registrada, prévia velha ou chave já usada)'),
      422: errorEnvelope(422, codesWith(422), 'Justificativa fora do leiaute ou recusa da autoridade'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'O pedido não chegou ao emissor ou a trilha está fora do ar'),
    },
  },
  manifestations: {
    tags, security, summary: 'Histórico da manifestação da nota recebida',
    description: 'Cada tentativa com o resultado, o protocolo do evento e o XML guardado. Exige notas recebidas: ver.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: common,
  },
  download: {
    tags, security, summary: 'Link curto para baixar o XML guardado da nota recebida',
    description: `XML completo (xml_recebido) ou do evento de manifestação (xml_evento) guardado pelo DZ23. URL assinada (ttlSeconds de 1 a ${RECEIVED_DOWNLOAD_TTL.max}; `
      + 'padrão 300). Exige notas recebidas: ver.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, fileId: { type: 'string', format: 'uuid' } } },
    response: { ...common, 503: errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Armazenamento ou trilha fora do ar; nenhum link foi gerado') },
  },
  settings: {
    tags, security, summary: 'Ciência automática das notas recebidas do estabelecimento',
    description: 'Padrão desligada (PEND-34). Devolve o estado e o previewHash para trocá-lo. Exige configuração fiscal: ver.',
    params: { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } },
    response: common,
  },
  autoAcknowledge: {
    tags, security, summary: 'Liga ou desliga a ciência automática do estabelecimento',
    description: 'Corpo { enabled, previewHash }. Só CIÊNCIA (nunca confirmação, desconhecimento ou operação não realizada). Decisão da dona (PEND-34). '
      + 'Exige configuração fiscal: aprovar.',
    params: { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } },
    response: { ...common, 409: errorEnvelope(409, codesWith(409), 'A configuração mudou depois da prévia') },
  },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes de qualquer leitura: sessão → empresa → RBAC → perfil. */
const accessFirst = (action: Extract<AccessAction, 'view' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  // F4-H6: a recebida não tem dono na empresa — "só os seus" não vê (403 ACCESS_OWN_ONLY), nem os contadores da lista.
  await requireCompanyWideAccess(request, { resource: 'fiscal_received', action });
};

/** F4-F2: configuração da ciência automática — `fiscal_setup` ver / aprovar (PEND-34: decisão da dona). */
const setupFirst = (action: Extract<AccessAction, 'view' | 'approve'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: 'fiscal_setup', action }); // FIX-O9: configuração não tem dono
};

export async function registerFiscalReceivedRoutes(app: FastifyInstance, dependencies: FiscalReceivedPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const logger = { error: (payload: Record<string, unknown>, message: string) => app.log.error(payload, message), warn: (payload: Record<string, unknown>, message: string) => app.log.warn(payload, message) };
  const backend = dependencies.backend ?? (postgresFiscalReceivedBackend(app.database) as FiscalReceivedBackend<unknown>);
  const storage = dependencies.storage ?? (app.hasDecorator('storage') ? app.storage : undefined);
  const archive: ReceivedArchiveWriter<unknown> = dependencies.archive ?? new FiscalArchiveService<unknown>({
    backend: postgresFiscalArchiveBackend(app.database) as FiscalArchiveBackend<unknown>,
    storage: storage ?? {
      putObject: async () => { throw new Error('armazenamento não registrado'); },
      createSignedDownloadUrl: async () => { throw new Error('armazenamento não registrado'); },
    },
    clock,
    logger,
    received: backend.archivePort,
  });
  const service = new FiscalReceivedService({
    backend, source: dependencies.source ?? notConnectedReceivedSource, archive, clock, logger, ...(storage ? { storage } : {}),
    accounting: dependencies.accounting ?? new FiscalAccountingRecorder({ calculations: new PostgresTaxCalculationRepository() }),
  });
  const manifestSender = dependencies.manifestSender
    ?? (app.hasDecorator('fiscalProviders') ? routerManifestSender(app.fiscalProviders.router as unknown as FiscalProviderResolver) : notConnectedManifestSender);
  const manifestation = new FiscalManifestationService({
    backend: dependencies.manifestationBackend ?? (postgresFiscalManifestationBackend(app.database) as FiscalManifestationBackend<unknown>),
    sender: manifestSender, clock, logger, ...(storage ? { storage } : {}), ...(dependencies.queue ? { queue: dependencies.queue } : {}),
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = (request: FastifyRequest, session: Session): ReceivedActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      actorKind: 'pessoa',
      requestId: request.id,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/fiscal/v2/received', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const providerStatus = query.status ?? query.providerStatus;
    const filters: ReceivedListQuery = {
      ...(query.establishmentId ? { establishmentId: query.establishmentId.toLowerCase() } : {}),
      ...(query.model ? { model: query.model } : {}),
      ...(providerStatus ? { providerStatus } : {}),
      ...(query.manifestation ? { manifestation: query.manifestation } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      ...(query.search ? { search: query.search } : {}),
      ...(query.hasXml !== undefined ? { hasXml: query.hasXml } : {}),
      ...(query.payable ? { payable: query.payable } : {}),
      ...(query.entered ? { entered: query.entered } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
    };
    const page = await service.list(contextOf(request, session), filters);
    return successResponse({ ...page, items: await manifestation.withSending(session.scope, page.items) }, request.id);
  });

  app.get('/api/fiscal/v2/received/suppliers', { schema: { ...schemas.suppliers, ...documentQuery(supplierQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = supplierQuery.parse(request.query ?? {});
    return successResponse(await service.supplierTotals(contextOf(request, session), {
      ...(query.establishmentId ? { establishmentId: query.establishmentId.toLowerCase() } : {}),
      ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}),
      ...(query.environment ? { environment: query.environment } : {}),
    }), request.id);
  });

  app.get('/api/fiscal/v2/received/:id', { schema: { ...schemas.get, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    const [received] = await manifestation.withSending(session.scope, [await service.get(contextOf(request, session), id.toLowerCase())]);
    return successResponse({ received }, request.id);
  });

  app.get('/api/fiscal/v2/received/capture-targets', { schema: { ...schemas.captureTargets, ...documentQuery(emptyQuery) }, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    emptyQuery.parse(request.query ?? {});
    return successResponse({ establishments: await service.captureTargets(contextOf(request, session)) }, request.id);
  });

  app.post('/api/fiscal/v2/received/capture', { schema: schemas.capture, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = captureBody.parse(request.body ?? {});
    try {
      const report = await service.capture(contextOf(request, session), body.establishmentId.toLowerCase());
      return successResponse({ report }, request.id);
    } catch (error) {
      if (error instanceof FiscalReceivedError && error.code === 'FISCAL_RECEIVED_TOO_SOON') {
        const seconds = Number(error.details?.retryAfterSeconds);
        if (Number.isFinite(seconds) && seconds > 0) void reply.header('retry-after', String(Math.ceil(seconds)));
      }
      throw error;
    }
  });

  /* ------------------------------------------- F4-F2: manifestação ------------------------------------------- */

  app.get('/api/fiscal/v2/received/:id/manifestation/preview', { schema: { ...schemas.manifestationPreview, ...documentQuery(previewQuery), ...documentParams(idParams) }, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const { kind } = previewQuery.parse(request.query ?? {});
    return successResponse({ preview: await manifestation.preview(contextOf(request, session), id.toLowerCase(), kind) }, request.id);
  });

  app.post('/api/fiscal/v2/received/:id/manifestation', { schema: schemas.manifest, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = manifestBody.parse(request.body ?? {});
    const result = await manifestation.manifest(contextOf(request, session), id.toLowerCase(), {
      kind: body.kind, previewHash: body.previewHash, idempotencyKey: body.idempotencyKey,
      ...(body.justification === undefined ? {} : { justification: body.justification }),
    });
    // Sem a prova do evento a nota não muda: 202 (repita com a mesma chave para concluir).
    if (result.manifestation.result !== 'registrado') void reply.code(202);
    return successResponse(result, request.id);
  });

  app.get('/api/fiscal/v2/received/:id/manifestations', { schema: { ...schemas.manifestations, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse({ manifestations: await manifestation.history(contextOf(request, session), id.toLowerCase()) }, request.id);
  });

  app.get('/api/fiscal/v2/received/:id/downloads/:fileId', { schema: { ...schemas.download, ...documentQuery(downloadQuery), ...documentParams(fileParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id, fileId } = fileParams.parse(request.params ?? {});
    const query = downloadQuery.parse(request.query ?? {});
    const result = await service.downloadUrl(contextOf(request, session), id.toLowerCase(), fileId.toLowerCase(), query.ttlSeconds ?? RECEIVED_DOWNLOAD_TTL.default);
    return successResponse(result, request.id);
  });

  app.get('/api/fiscal/v2/received/settings/:establishmentId', { schema: { ...schemas.settings, ...documentQuery(emptyQuery), ...documentParams(establishmentParams) }, preValidation: setupFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { establishmentId } = establishmentParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse({ settings: await manifestation.settings(contextOf(request, session), establishmentId.toLowerCase()) }, request.id);
  });

  app.put('/api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge', { schema: schemas.autoAcknowledge, preValidation: setupFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { establishmentId } = establishmentParams.parse(request.params ?? {});
    const body = autoAcknowledgeBody.parse(request.body ?? {});
    const settings = await manifestation.setAutoAcknowledge(contextOf(request, session), {
      establishmentId: establishmentId.toLowerCase(), enabled: body.enabled, previewHash: body.previewHash,
    });
    return successResponse({ settings }, request.id);
  });
}
