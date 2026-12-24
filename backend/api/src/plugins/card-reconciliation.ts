import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import {
  ACQUIRER_FILE_MAX_BYTES,
  ACQUIRER_LINE_KINDS,
  CARD_RECON_ERROR_CODES,
  CardReconError,
  CardReconciliationService,
  MATCH_STATES,
  MAX_CONFIRM_ITEMS,
  cardReconErrorStatus,
  postgresCardReconBackend,
} from '../card-reconciliation/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { companyBusinessUnitIds } from './pos-v2-sales.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { CardReconActorContext, CardReconBackend, CardReconScope } from '../card-reconciliation/index.js';

/**
 * F5-D5: API da conciliação de cartões (arquivo do adquirente; hoje SINTÉTICO, PEND-83). Aparece em Caixa → Conciliação de
 * cartões e em Financeiro → Conciliação (aba); o perfil é o da conciliação (`reconciliation`).
 *
 *   GET  /api/card-reconciliation/files                   conciliação: ver      arquivos importados (mais recentes, depois id)
 *   POST /api/card-reconciliation/files                   conciliação: criar    importa (idempotencyKey 16–128) e casa as linhas
 *   GET  /api/card-reconciliation/files/:id               conciliação: ver      arquivo com o resumo
 *   POST /api/card-reconciliation/files/:id/match         conciliação: criar    casa de novo as linhas sem par (venda que chegou depois)
 *   GET  /api/card-reconciliation/matches                 conciliação: ver      casamentos ativos (fileId, state, kind, limit, cursor)
 *   GET  /api/card-reconciliation/matches/:id             conciliação: ver
 *   POST /api/card-reconciliation/confirm-preview         conciliação: criar    prévia da baixa no financeiro + previewHash
 *   POST /api/card-reconciliation/confirm                 conciliação: criar    baixa no financeiro (taxa e líquido), uma vez
 *   POST /api/card-reconciliation/matches/:id/undo        conciliação: aprovar  desfaz (motivo; estorna o financeiro se confirmado)
 *   GET  /api/card-reconciliation/pending                 conciliação: ver      sem par + venda em cartão sem linha após o prazo
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) — tudo
 * no `preValidation`, ANTES do corpo e de qualquer leitura que revele existência — → zod (400) → serviço numa transação da
 * empresa, com a trilha na mesma transação → `successResponse`. Unidade: só o DONO vê todas; os outros, a lista da sessão
 * (SEMPRE lista; vazia = só o que não tem unidade). Conta fora do escopo de contas do perfil → 404 como inexistente. O arquivo
 * vem em base64 no corpo (até 5 MiB decodificado); nada dele é ecoado.
 *
 * Inventário de acesso: fragmento `f5-conciliacao-cartoes`. Junção: `app.ts` chama `registerCardReconciliationRoutes(app,
 * cardReconciliation)` depois de `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type CardReconciliationPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryCardReconBackend()`. */
  backend?: CardReconBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** As unidades da empresa para o DONO. Padrão: `business_units` numa transação curta, antes da operação. */
  ownerBusinessUnitIds?: (scope: { tenantId: string; companyId: string }) => Promise<string[]>;
  now?: () => Date;
};

type Action = 'view' | 'create' | 'approve';
type Session = { scope: CardReconScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
// base64 de até 5 MiB (4/3 do tamanho, com folga do preenchimento).
const MAX_BASE64 = Math.ceil(ACQUIRER_FILE_MAX_BYTES / 3) * 4;
const importBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  fileName: z.string().max(200),
  contentBase64: z.string().min(4).max(MAX_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/u, 'Envie o arquivo em base64.'),
  bankAccountId: UUID.nullable().optional(),
}).strict();
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).strict();
const matchesQuery = z.object({
  fileId: UUID.optional(), state: z.enum(MATCH_STATES).optional(), kind: z.enum(ACQUIRER_LINE_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(), cursor: z.string().max(400).optional(),
}).strict();
const previewBody = z.object({ matchIds: z.array(UUID).min(1).max(MAX_CONFIRM_ITEMS) }).strict();
const confirmBody = z.object({
  matchIds: z.array(UUID).min(1).max(MAX_CONFIRM_ITEMS), previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash da prévia.'),
  acceptDivergence: z.boolean().optional(),
}).strict();
const undoBody = z.object({ reason: z.string().max(500) }).strict();
const pendingQuery = z.object({ days: z.coerce.number().int().min(1).max(60).optional() }).strict();
const emptyBody = z.object({}).strict();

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

const codesWith = (status: number) => CARD_RECON_ERROR_CODES.filter((code) => cardReconErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação na conciliação (código ACCESS_ACTION_DENIED)');
const E404 = errorEnvelope(404, codesWith(404), 'Arquivo, casamento ou conta não encontrado nesta empresa (ou fora do seu alcance)');
const E409 = errorEnvelope(409, codesWith(409), 'Arquivo já importado, chave reusada, prévia velha, casamento não confirmável, desfeito ou conciliado no extrato');
const E422 = errorEnvelope(422, codesWith(422), 'Arquivo fora do formato, grande demais, com número de cartão, ou motivo fora do tamanho');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 };
const write = { 200: ok('Gravado (ou o mesmo de antes)'), 201: ok('Importado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Conciliação de cartões'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const doc = <R extends typeof read | typeof write>(summary: string, description: string, response: R, withParams = false) =>
  ({ tags, security, summary, description, response, ...(withParams ? { params } : {}) }) as const;

function sessionOf(request: FastifyRequest, action: Action): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write', { ...scope, scope: 'company' });
  // Unidades da sessão SEMPRE como lista (vazia = só registros sem unidade; nunca "sem filtro").
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  return { scope: { ...scope, businessUnitIds }, actorId: actor.id };
}

export async function registerCardReconciliationRoutes(app: FastifyInstance, dependencies: CardReconciliationPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresCardReconBackend(app.database) as CardReconBackend<unknown>);
  const service = new CardReconciliationService(backend, dependencies.now ? { now: dependencies.now } : {});
  const sink = dependencies.audit ?? auditSinkOf(app);
  const accessOf = new WeakMap<FastifyRequest, EffectiveAccess>();
  const ownerUnitsOf = new WeakMap<FastifyRequest, string[]>();
  const ownerBusinessUnitIds = dependencies.ownerBusinessUnitIds ?? ((scope: { tenantId: string; companyId: string }) => companyBusinessUnitIds(app.database, scope));

  /**
   * Barreiras antes do corpo: sessão → empresa → RBAC → perfil. F5-H2: arquivo do adquirente, casamentos e baixas não têm dono
   * por registro (são da empresa) — "só os seus" recebe 403 ACCESS_OWN_ONLY (falha fechada: não há o que filtrar).
   */
  const accessFirst = (action: Action) => async (request: FastifyRequest) => {
    const session = sessionOf(request, action);
    const access = await requireCompanyWideAccess(request, { resource: 'reconciliation', action });
    accessOf.set(request, access);
    if (access.isOwner === true) ownerUnitsOf.set(request, await ownerBusinessUnitIds({ tenantId: session.scope.tenantId, companyId: session.scope.companyId }));
  };

  const contextOf = (request: FastifyRequest, action: Action): CardReconActorContext => {
    const session = sessionOf(request, action);
    const access = accessOf.get(request);
    if (!access) throw new Error('CARD_RECONCILIATION_ACCESS_NOT_RESOLVED');
    // Só o DONO vê todas as unidades (mesmo sem vínculo); para os outros, a lista da sessão — SEMPRE lista, mesmo vazia.
    const ownerUnits = access.isOwner === true ? ownerUnitsOf.get(request) : undefined;
    const scope = ownerUnits ? { ...session.scope, businessUnitIds: [...new Set([...(session.scope.businessUnitIds ?? []), ...ownerUnits])].sort() } : session.scope;
    const hook = auditHook(request, sink);
    return {
      scope,
      actorId: session.actorId,
      // Falha fechado (FIX-O5 F-02, como a conciliação da F3): perfil que não é dono sem escopo de contas não vê conta nenhuma.
      bankAccountIds: access.isOwner === true ? 'all' : (access.scopes?.bankAccountIds ?? []),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/card-reconciliation/files', {
    schema: { ...doc('Lista os arquivos do adquirente', 'Query limit (1–200). Mais recentes primeiro, depois id. Exige conciliação: ver.', read), ...documentQuery(listQuery) }, preValidation: accessFirst('view'),
  }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    return successResponse({ items: await service.listFiles(contextOf(request, 'view'), query.limit ?? 50) }, request.id);
  });

  app.post('/api/card-reconciliation/files', {
    bodyLimit: MAX_BASE64 + 4096,
    schema: doc('Importa o arquivo do adquirente e casa as linhas',
      'Corpo { idempotencyKey (16–128), fileName, contentBase64 (CSV SINTÉTICO até 5 MiB), bankAccountId? (conta em que o adquirente deposita) }. '
      + 'Mesmo arquivo de novo → 409 CARD_FILE_ALREADY_IMPORTED; mesma chave e mesmo arquivo → o mesmo resultado (replayed). Arquivo com número de cartão → 422, nada gravado. Exige conciliação: criar.', write),
    preValidation: accessFirst('create'),
  }, async (request, reply) => {
    const body = importBody.parse(request.body);
    const bytes = Buffer.from(body.contentBase64, 'base64');
    if (bytes.byteLength > ACQUIRER_FILE_MAX_BYTES) throw new CardReconError('CARD_FILE_TOO_LARGE');
    const result = await service.importFile(contextOf(request, 'create'), {
      fileName: body.fileName, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), bankAccountId: body.bankAccountId ?? null,
    }, body.idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.get('/api/card-reconciliation/files/:id', {
    schema: { ...doc('Mostra um arquivo do adquirente', 'Com o resumo (conciliados, divergentes, sem par, confirmados). Exige conciliação: ver.', read, true), ...documentParams(idParams) }, preValidation: accessFirst('view'),
  }, async (request) => successResponse(await service.getFile(contextOf(request, 'view'), idParams.parse(request.params ?? {}).id), request.id));

  app.post('/api/card-reconciliation/files/:id/match', {
    schema: doc('Casa de novo as linhas sem par', 'Corpo vazio. Linhas sem par ganham a venda que chegou depois; o par desfeito não volta sozinho. Exige conciliação: criar.', write, true),
    preValidation: accessFirst('create'),
  }, async (request) => {
    const { id } = idParams.parse(request.params ?? {});
    emptyBody.parse(request.body ?? {});
    return successResponse(await service.match(contextOf(request, 'create'), id), request.id);
  });

  app.get('/api/card-reconciliation/matches', {
    schema: { ...doc('Lista os casamentos', 'Query fileId?, state?, kind?, limit (1–200), cursor. Mais recentes primeiro, depois id. Exige conciliação: ver.', read), ...documentQuery(matchesQuery) },
    preValidation: accessFirst('view'),
  }, async (request) => {
    const query = matchesQuery.parse(request.query ?? {});
    return successResponse(await service.listMatches(contextOf(request, 'view'), {
      ...(query.fileId ? { fileId: query.fileId } : {}), ...(query.state ? { state: query.state } : {}), ...(query.kind ? { kind: query.kind } : {}),
      ...(query.limit ? { limit: query.limit } : {}), ...(query.cursor ? { cursor: query.cursor } : {}),
    }), request.id);
  });

  app.get('/api/card-reconciliation/matches/:id', {
    schema: { ...doc('Mostra um casamento', 'Exige conciliação: ver. Venda de unidade fora do alcance → 404 como inexistente.', read, true), ...documentParams(idParams) }, preValidation: accessFirst('view'),
  }, async (request) => successResponse({ match: await service.getMatch(contextOf(request, 'view'), idParams.parse(request.params ?? {}).id) }, request.id));

  app.post('/api/card-reconciliation/confirm-preview', {
    schema: doc('Prévia da baixa no financeiro', 'Corpo { matchIds (1–50) }. Taxa (despesa) e líquido (transferência) por casamento e o previewHash. Exige conciliação: criar.', write),
    preValidation: accessFirst('create'),
  }, async (request) => {
    const body = previewBody.parse(request.body);
    return successResponse({ preview: await service.confirmPreview(contextOf(request, 'create'), body.matchIds) }, request.id);
  });

  app.post('/api/card-reconciliation/confirm', {
    schema: doc('Dá baixa no financeiro das liquidações casadas',
      'Corpo { matchIds (1–50), previewHash, acceptDivergence? }. Uma vez por casamento (repetir devolve replayed); prévia mudou → 409. Exige conciliação: criar; '
        + 'com acceptDivergence = true (taxa acima da contratada vai para despesa), exige também conciliação: aprovar (403 antes de ler qualquer casamento).', write),
    preValidation: accessFirst('create'),
  }, async (request) => {
    const body = confirmBody.parse(request.body);
    // FIX-O10C (1B-B-05): aceitar a divergência é decisão de quem aprova (como em Compras e no inventário), não de quem importa.
    if (body.acceptDivergence === true) await requireCompanyWideAccess(request, { resource: 'reconciliation', action: 'approve' });
    return successResponse(await service.confirm(contextOf(request, 'create'), body), request.id);
  });

  app.post('/api/card-reconciliation/matches/:id/undo', {
    schema: doc('Desfaz o casamento', 'Corpo { reason (10–500) }. Estorna o financeiro se já confirmado; o par desfeito não volta sozinho. Exige conciliação: aprovar.', write, true),
    preValidation: accessFirst('approve'),
  }, async (request) => {
    const { id } = idParams.parse(request.params ?? {});
    const body = undoBody.parse(request.body);
    return successResponse(await service.undo(contextOf(request, 'approve'), id, body), request.id);
  });

  app.get('/api/card-reconciliation/pending', {
    schema: { ...doc('Pendências da conciliação de cartões',
      'Query days (1–60, padrão 3): linhas sem par (até 200) e pagamentos em cartão do PDV sem linha do adquirente depois do prazo (até 500). '
      + 'salesWithoutLineTruncated / unmatchedLinesTruncated = true quando a lista passou do teto e NÃO está completa. Exige conciliação: ver.', read), ...documentQuery(pendingQuery) },
    preValidation: accessFirst('view'),
  }, async (request) => {
    const query = pendingQuery.parse(request.query ?? {});
    return successResponse(await service.pending(contextOf(request, 'view'), query.days ? { days: query.days } : {}), request.id);
  });
}
