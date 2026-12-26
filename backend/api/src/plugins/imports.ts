import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { IMPORT_LIMITS, IMPORT_TARGETS, ImportError, ImportService, postgresImportBackend, templateCsv } from '../imports/index.js';
import { decidePartyDelete, decidePartyEdit } from '../routes/parties/party-access.js';
import {
  batchParamsSchema,
  commitBodySchema,
  commitImportRouteSchema,
  companyQuerySchema,
  getImportRouteSchema,
  importErrorsCsvRouteSchema,
  importTemplateRouteSchema,
  listImportRowsRouteSchema,
  mappingBodySchema,
  rowsQuerySchema,
  templateParamsSchema,
  undoImportRouteSchema,
  updateImportMappingRouteSchema,
  uploadFieldsSchema,
  uploadImportRouteSchema,
} from '../routes/imports/imports.schemas.js';
import { parseMultipart } from '../routes/imports/multipart.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { ExistingRecord, ImportBackend, ImportBatch, ImportContext, ImportScope, ImportTarget } from '../imports/index.js';
import type { PartyRole } from '../parties/index.js';

export type ImportsPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, RLS por empresa). App de teste: `inMemoryImportBackend({ parties, catalog })`. */
  backend?: ImportBackend<unknown>;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
};

/**
 * F2-E1: importação por planilha (CSV/XLSX) com prévia, erros por linha e lote desfazível.
 *   POST   /api/imports                      multipart: file, target, source? → 201 prévia
 *   GET    /api/imports/:id                  situação do lote
 *   GET    /api/imports/:id/rows             ?status=&page=&pageSize=
 *   GET    /api/imports/:id/errors.csv       linhas com problema e valores originais
 *   PATCH  /api/imports/:id/mapping          { columnMap } (só na prévia)
 *   POST   /api/imports/:id/commit           { duplicateMode, idempotencyKey }
 *   DELETE /api/imports/:id                  desfaz (remove o que criou e não foi usado)
 *   GET    /api/imports/templates/:file      modelo DZ23 (<destino>.csv)
 * Acesso: `data_imports` (ver/criar/excluir) E a ação no recurso de destino (clientes → customers,
 * fornecedores → suppliers, produtos/serviços → products; F3-C7: títulos → finance_receivables OU
 * finance_payables, com a direção de cada linha conferida na prévia e o escopo de conta/centro de custo
 * do perfil; saldos iniciais → bank_accounts com `edit`); decisão do perfil ANTES do corpo
 * (`preParsing` no envio do arquivo, `preValidation` nas demais). Fragmento `f2-importacoes`.
 * Junção: `app.ts` chama `registerImportsRoutes(app)` depois do controle de acesso e de
 * `registerAuditTrailRoutes`; o app de teste passa `{ backend: inMemoryImportBackend(...) }`.
 * O leitor de multipart é registrado num contexto filho (não vale para as outras rotas da API).
 */
/** Recursos do destino: basta a ação em UM deles (F3-C7: títulos a receber ou a pagar; a linha confere a direção). */
const TARGET_RESOURCES: Readonly<Record<ImportTarget, readonly AccessResource[]>> = {
  clientes: ['customers'],
  fornecedores: ['suppliers'],
  produtos: ['products'],
  servicos: ['products'],
  'finance-titles': ['finance_receivables', 'finance_payables'],
  'bank-opening-balances': ['bank_accounts'],
};
const TARGET_ROLE: Readonly<Partial<Record<ImportTarget, PartyRole>>> = { clientes: 'customer', fornecedores: 'supplier' };
const DESTINATION_RESOURCES: readonly AccessResource[] = ['customers', 'suppliers', 'products', 'finance_receivables', 'finance_payables', 'bank_accounts'];

/**
 * F3-C7: o saldo inicial ALTERA a conta (bank_accounts `create` é transferência, F3-A1): enviar, gravar e
 * desfazer saldos pedem `edit`. Os demais destinos usam a ação da rota.
 */
function destinationAction(resource: AccessResource, action: AccessAction): AccessAction {
  return resource === 'bank_accounts' && action !== 'view' ? 'edit' : action;
}

function destinationTargets(resources: readonly AccessResource[], action: AccessAction): AccessTarget[] {
  return resources.map((resource) => ({ resource, action: destinationAction(resource, action) }));
}
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Arquivo de até 10 MB + folga do envelope multipart. */
const MULTIPART_BODY_LIMIT = IMPORT_LIMITS.maxFileBytes + 1024 * 1024;

type RouteDependencies = { service: ImportService<unknown>; audit: AuditSink | undefined };
type DataPermission = 'workspace:data:read' | 'workspace:data:write';

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): ImportScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** Sessão, empresa, RBAC e `data_imports.<ação>`; no envio, também criar em ALGUM destino. */
function importsAccessFirst(action: AccessAction, anyDestination = false) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'data_imports', action });
    if (anyDestination) await requireAnyAccess(request, destinationTargets(DESTINATION_RESOURCES, action));
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

function deny(access: EffectiveAccess, actorId: string, resource: AccessResource, action: AccessAction, ownerId?: string): void {
  const target = { resource, action, ...(ownerId === undefined ? {} : { record: { ownerId } }) };
  const decision = decideAccess(actorId, access, target);
  if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
}

/** Nenhum dos recursos do destino permite a ação → 403 (decisão do primeiro, como `requireAnyAccess`). */
function denyAll(access: EffectiveAccess, actorId: string, resources: readonly AccessResource[], action: AccessAction): void {
  const targets = destinationTargets(resources, action);
  if (targets.some((target) => decideAccess(actorId, access, target).allowed)) return;
  deny(access, actorId, targets[0]!.resource, targets[0]!.action);
}

function context(request: FastifyRequest, dependencies: RouteDependencies, scope: ImportScope, actorId: string, access: EffectiveAccess): ImportContext<unknown> {
  return {
    scope,
    actorId,
    // F3-C7: o financeiro confere por linha o direito na direção e o escopo de conta/centro do perfil.
    access,
    audit: async (event, transaction) => {
      const sink = dependencies.audit;
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
  };
}

/** O lote da empresa que quem pede pode ver/usar (data_imports com o dono do lote + a ação no destino). */
async function batchFor(request: FastifyRequest, dependencies: RouteDependencies, scope: ImportScope, action: AccessAction): Promise<{ batch: ImportBatch; access: EffectiveAccess; actorId: string }> {
  const actorId = requireAuthentication(request).id;
  const { id } = batchParamsSchema.parse(request.params);
  if (!UUID_PATTERN.test(id)) throw new ImportError('IMPORT_BATCH_NOT_FOUND');
  const batch = await dependencies.service.get(scope, id);
  const access = await effectiveAccess(request);
  deny(access, actorId, 'data_imports', action, batch.createdBy);
  denyAll(access, actorId, TARGET_RESOURCES[batch.target], action === 'view' ? 'view' : action);
  return { batch, access, actorId };
}

function canUpdate(target: ImportTarget, actorId: string, access: EffectiveAccess) {
  return (existing: ExistingRecord): boolean => {
    // F3-C7: título do financeiro e saldo inicial nunca são atualizados pela importação.
    if (target === 'finance-titles' || target === 'bank-opening-balances') return false;
    const role = TARGET_ROLE[target];
    if (role) return decidePartyEdit(actorId, access, { roles: (existing.roles ?? []) as PartyRole[], ownerId: existing.ownerId }, [role]).allowed;
    return decideAccess(actorId, access, { resource: 'products', action: 'edit', record: { ownerId: existing.ownerId } }).allowed;
  };
}

function canRemove(target: ImportTarget, actorId: string, access: EffectiveAccess) {
  return (existing: ExistingRecord): boolean => {
    // F3-C7: desfazer título = cancelar parcela (`delete`) e, se a importação deu baixa, estornar (`approve`),
    // na direção do título e com o dono ("só os seus"). Saldo inicial: `edit` na conta.
    if (target === 'finance-titles') {
      const direction = existing.finance?.direction;
      if (!direction) return false;
      const resource: AccessResource = direction === 'receber' ? 'finance_receivables' : 'finance_payables';
      const record = { ownerId: existing.ownerId };
      if (!decideAccess(actorId, access, { resource, action: 'delete', record }).allowed) return false;
      return !existing.finance?.settled || decideAccess(actorId, access, { resource, action: 'approve', record }).allowed;
    }
    if (target === 'bank-opening-balances') return decideAccess(actorId, access, { resource: 'bank_accounts', action: 'edit' }).allowed;
    if (TARGET_ROLE[target]) return decidePartyDelete(actorId, access, { roles: (existing.roles ?? []) as PartyRole[], ownerId: existing.ownerId }).allowed;
    return decideAccess(actorId, access, { resource: 'products', action: 'delete', record: { ownerId: existing.ownerId } }).allowed;
  };
}

function batchView(batch: ImportBatch) {
  const { commitKey: _commitKey, ...view } = batch;
  return view;
}

function sendCsv(reply: FastifyReply, fileName: string, body: string) {
  return reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${fileName}"`)
    .header('cache-control', 'no-store')
    .send(body);
}

export async function registerImportsRoutes(app: FastifyInstance, dependencies: ImportsPluginDependencies = {}): Promise<void> {
  await app.register(async (scoped) => {
    // Corpo multipart cru (com teto) só neste contexto; o leitor é o `parseMultipart` do tratador.
    scoped.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: MULTIPART_BODY_LIMIT }, (_request, body, done) => done(null, body));

    const routeDependencies: RouteDependencies = {
      service: new ImportService<unknown>(dependencies.backend ?? (postgresImportBackend(scoped.database) as ImportBackend<unknown>), {
        onAnnounceFailure: (error) => app.log.warn({ event: 'import_statistics_announce_failed', err: error }, 'A importação foi gravada, mas o aviso para atualizar a estatística do banco falhou.'),
      }),
      audit: dependencies.audit ?? auditSinkOf(app),
    };

    scoped.post('/api/imports', {
      schema: uploadImportRouteSchema,
      bodyLimit: MULTIPART_BODY_LIMIT,
      // Ler e validar 10 MB custa CPU: no máximo 10 envios por minuto por sessão/endereço.
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      // Perfil ANTES de ler o corpo; depois, arquivo grande demais pelo Content-Length nem é lido.
      preParsing: async (request, _reply, payload) => {
        await importsAccessFirst('create', true)(request);
        const length = Number(request.headers['content-length'] ?? 0);
        if (Number.isFinite(length) && length > MULTIPART_BODY_LIMIT) throw new ImportError('IMPORT_FILE_TOO_LARGE');
        return payload;
      },
    }, async (request, reply) => {
      const scope = sessionScope(request, 'workspace:data:write');
      const actorId = requireAuthentication(request).id;
      companyQuerySchema.parse(queryObject(request));
      const { fields, file } = parseMultipart(request.body, request.headers['content-type']);
      const { target, source } = uploadFieldsSchema.parse({ ...fields });
      const access = await requireAnyAccess(request, destinationTargets(TARGET_RESOURCES[target], 'create'));
      if (!file) throw new ImportError('IMPORT_FILE_REQUIRED');
      const preview = await routeDependencies.service.preview(context(request, routeDependencies, scope, actorId, access), {
        target, ...(source ? { source } : {}), fileName: file.fileName, content: file.content,
      });
      return reply.status(201).send(successResponse(preview, request.id));
    });

    scoped.get('/api/imports/templates/:file', { schema: { ...importTemplateRouteSchema, ...documentQuery(companyQuerySchema), ...documentParams(templateParamsSchema) }, preValidation: importsAccessFirst('view') }, async (request, reply) => {
      sessionScope(request, 'workspace:data:read');
      companyQuerySchema.parse(queryObject(request));
      const { file } = templateParamsSchema.parse(request.params);
      const target = IMPORT_TARGETS.find((candidate) => `${candidate}.csv` === file);
      if (!target) throw new ImportError('IMPORT_TEMPLATE_NOT_FOUND');
      return sendCsv(reply, `modelo-dz23-${target}.csv`, templateCsv(target));
    });

    scoped.get('/api/imports/:id', { schema: { ...getImportRouteSchema, ...documentQuery(companyQuerySchema), ...documentParams(batchParamsSchema) }, preValidation: importsAccessFirst('view') }, async (request) => {
      const scope = sessionScope(request, 'workspace:data:read');
      companyQuerySchema.parse(queryObject(request));
      const { batch } = await batchFor(request, routeDependencies, scope, 'view');
      return successResponse(batchView(batch), request.id);
    });

    scoped.get('/api/imports/:id/rows', { schema: { ...listImportRowsRouteSchema, ...documentQuery(rowsQuerySchema), ...documentParams(batchParamsSchema) }, preValidation: importsAccessFirst('view') }, async (request) => {
      const scope = sessionScope(request, 'workspace:data:read');
      const query = rowsQuerySchema.parse(queryObject(request));
      const { batch } = await batchFor(request, routeDependencies, scope, 'view');
      const result = await routeDependencies.service.rows(scope, batch.id, {
        ...(query.status ? { status: query.status } : {}), page: query.page, pageSize: query.pageSize,
      });
      return successResponse({
        items: result.items.map(({ normalized, ...row }) => ({ ...row, normalized: normalized === null ? null : withoutKey(normalized) })),
        total: result.total,
        page: query.page,
        pageSize: query.pageSize,
      }, request.id);
    });

    scoped.get('/api/imports/:id/errors.csv', { schema: { ...importErrorsCsvRouteSchema, ...documentQuery(companyQuerySchema), ...documentParams(batchParamsSchema) }, preValidation: importsAccessFirst('view') }, async (request, reply) => {
      const scope = sessionScope(request, 'workspace:data:read');
      companyQuerySchema.parse(queryObject(request));
      const { batch } = await batchFor(request, routeDependencies, scope, 'view');
      return sendCsv(reply, `erros-importacao-${batch.id}.csv`, await routeDependencies.service.errorsCsv(scope, batch.id));
    });

    scoped.patch('/api/imports/:id/mapping', { schema: updateImportMappingRouteSchema, preValidation: importsAccessFirst('create') }, async (request) => {
      const scope = sessionScope(request, 'workspace:data:write');
      companyQuerySchema.parse(queryObject(request));
      const { batch, access, actorId } = await batchFor(request, routeDependencies, scope, 'create');
      const { columnMap } = mappingBodySchema.parse(request.body);
      const result = await routeDependencies.service.updateMapping(context(request, routeDependencies, scope, actorId, access), batch.id, columnMap);
      return successResponse(result, request.id);
    });

    scoped.post('/api/imports/:id/commit', { schema: commitImportRouteSchema, preValidation: importsAccessFirst('create') }, async (request) => {
      const scope = sessionScope(request, 'workspace:data:write');
      companyQuerySchema.parse(queryObject(request));
      const { batch, access, actorId } = await batchFor(request, routeDependencies, scope, 'create');
      const body = commitBodySchema.parse(request.body);
      if (body.duplicateMode === 'atualizar') denyAll(access, actorId, TARGET_RESOURCES[batch.target], 'edit');
      const result = await routeDependencies.service.commit(context(request, routeDependencies, scope, actorId, access), batch.id, {
        duplicateMode: body.duplicateMode,
        idempotencyKey: body.idempotencyKey,
        canUpdate: canUpdate(batch.target, actorId, access),
      });
      return successResponse(result, request.id);
    });

    scoped.delete('/api/imports/:id', { schema: undoImportRouteSchema, preValidation: importsAccessFirst('delete') }, async (request) => {
      const scope = sessionScope(request, 'workspace:data:write');
      companyQuerySchema.parse(queryObject(request));
      const { batch, access, actorId } = await batchFor(request, routeDependencies, scope, 'delete');
      const result = await routeDependencies.service.undo(context(request, routeDependencies, scope, actorId, access), batch.id, {
        canRemove: canRemove(batch.target, actorId, access),
      });
      return successResponse(result, request.id);
    });
  });
}

function withoutKey(normalized: Record<string, unknown>): Record<string, unknown> {
  const { _key: _ignored, ...rest } = normalized;
  return rest;
}
