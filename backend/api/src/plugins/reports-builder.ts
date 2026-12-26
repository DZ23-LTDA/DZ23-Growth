import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { definitionExportResolver } from '../reports/builder/definition-export.js';
import { REPORT_DATASETS } from '../reports/builder/datasets/index.js';
import { ReportDefinitionsService, assertReportsShare, definitionCapabilities, reportListCapabilities } from '../reports/builder/definitions.service.js';
import { CONSTRUTOR_METRICS } from '../reports/catalog/metrics/construtor.metrics.js';
import { METRIC_CATALOG } from '../reports/catalog/index.js';
import { buildReportScope, metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor } from '../reports/engine/index.js';
import { postgresReportExportBackend } from '../reports/export/export.repository.js';
import { postgresRequesterAccess } from '../reports/export/requester-access.js';
import { REPORTS_LIBRARY } from '../reports/library/index.js';
import { definitionSendImpact, postgresReportScheduleBackend } from '../reports/schedules/index.js';
import { ReportViewsService, postgresDefinitionsRepository, postgresViewsRepository, viewCapabilities } from '../reports/views/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MetricDefinition } from '../../../shared/src/report-metric.types.js';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../database/connection/client.js';
import type { Dataset } from '../reports/builder/dataset.types.js';
import type { DefinitionsRepository } from '../reports/builder/definitions.repository.js';
import type { DefinitionView, ReportActor } from '../reports/builder/definitions.service.js';
import type { AnyLibraryReport, ReportReadExecutor, ReportScope, ReportScopeDependencies } from '../reports/engine/index.js';
import type { RequesterAccessResolver } from '../reports/export/export.service.js';
import type { ReportScheduleBackend } from '../reports/schedules/index.js';
import type { ViewOutput, ViewsRepository } from '../reports/views/index.js';

/**
 * F6-D1 (REQ-F6-010, REQ-F6-011, REQ-F6-012, REQ-F6-013, REQ-F6-030, REQ-F6-036, REQ-F6-045): construtor, definições
 * versionadas e visões salvas (ADR-0009 §2.6 e §2.7).
 *
 *   GET    /api/reports/datasets                          relatórios: ver     conjuntos que o perfil usa e com o módulo ligado
 *   POST   /api/reports/definitions/preview               relatórios: ver     executa sem salvar (+ acesso do conjunto)
 *   POST   /api/reports/definitions                       relatórios: criar   cria (privada, versão 1; idempotencyKey 16–128)
 *   GET    /api/reports/definitions                       relatórios: ver     as próprias + as da empresa
 *   GET    /api/reports/definitions/:id                   relatórios: ver     uma (privada alheia/outra empresa → 404)
 *   PATCH  /api/reports/definitions/:id                   relatórios: editar  "só os seus"; expectedVersion; grava versão nova
 *   DELETE /api/reports/definitions/:id                   relatórios: excluir "só os seus"; arquiva
 *   GET    /api/reports/definitions/:id/run               relatórios: ver     executa com o acesso de quem abre
 *   POST   /api/reports/definitions/:id/share/preview     relatórios: editar sem "só os seus" (dono e administrador)
 *   POST   /api/reports/definitions/:id/share             idem, com previewHash (mudou → 409 REPORT_PREVIEW_STALE)
 *   GET    /api/reports/views                             relatórios: ver     as próprias + as da empresa
 *   POST   /api/reports/views                             relatórios: ver     salva visão PRIVADA (A1; idempotencyKey)
 *   PATCH  /api/reports/views/:id                         relatórios: ver     a própria privada; senão editar com "só os seus"
 *   DELETE /api/reports/views/:id                         relatórios: ver     a própria privada; senão excluir com "só os seus"
 *   GET    /api/reports/views/:id/run                     relatórios: ver     abre com o acesso de quem abre
 *   POST   /api/reports/views/:id/share/preview|share     relatórios: editar sem "só os seus" (dono e administrador)
 *
 * Ordem (ADR-0009 §2.6), no `preValidation`, ANTES de ler o corpo: sessão (401) → empresa ativa da sessão (`companyId` de
 * outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC (leitura ou escrita) → perfil de relatórios (403 ACCESS_*). Depois:
 * corpo (400 REPORT_REQUEST_INVALID / REPORT_DEFINITION_INVALID) → serviço → trilha na MESMA transação (503 sem trilha).
 * As tabelas `report_*` NÃO passam pelo caminho dos registros de workspace (TRIAGEM-W2 #19).
 * Junção: `app.ts` chama `registerReportsBuilderRoutes(app, reportsBuilder)` depois de `registerAccessControl` e de
 * `registerReportsLibraryRoutes`.
 */
export type ReportsBuilderPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `InMemoryDefinitionsRepository`. */
  definitions?: DefinitionsRepository<unknown>;
  /** Padrão: Postgres. App de teste: `InMemoryViewsRepository`. */
  views?: ViewsRepository<unknown>;
  /** Conjuntos do construtor. Padrão: `REPORT_DATASETS` (arquivo de junção da B3). */
  datasets?: readonly Dataset[];
  /** Relatórios da biblioteca (alvo das visões). Padrão: `REPORTS_LIBRARY` (arquivo de junção da B2). */
  reports?: readonly AnyLibraryReport[];
  executor?: ReportReadExecutor;
  now?: () => Date;
  timeZoneOf?: ReportScopeDependencies['timeZoneOf'];
  moduleEnabled?: (scope: { tenantId: string; companyId: string }, moduleId: string) => Promise<boolean>;
  /** Envios agendados e o acesso atual de cada pessoa, para o aviso antes de editar (FIX-REV-B, B7). Padrão: Postgres; com definições em memória, sem aviso. */
  sends?: { backend: ReportScheduleBackend<unknown>; requesterAccess: RequesterAccessResolver };
  statementTimeoutMs?: number;
  /** Catálogo de métricas. Padrão: `METRIC_CATALOG` + as do construtor (R-F6-08). */
  metricCatalog?: readonly MetricDefinition[];
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  newId?: () => string;
};

/** Módulo do menu de cada conjunto (`Dataset.module`) → módulo da empresa (`workspace-module-catalog`). */
export const DATASET_WORKSPACE_MODULE: Readonly<Record<string, string>> = Object.freeze({
  vendas: 'crm',
  financeiro: 'finance',
  estoque: 'inventory',
  compras: 'purchases',
  contratos: 'contracts',
});

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify só descreve; quem valida é o zod/compilador, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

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
const E400 = errorEnvelope(400, ['REPORT_REQUEST_INVALID', 'REPORT_DEFINITION_INVALID', 'REPORT_QUERY_INVALID', 'REPORT_PAGE_INVALID', 'REPORT_CURSOR_INVALID'],
  'Pedido fora do formato, definição fora da lista fechada do conjunto, filtro, página ou cursor inválidos');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'REPORT_DATASET_DENIED'],
  'O perfil não permite a ação em relatórios, o item é de outra pessoa ("só os seus"), o conjunto ou a medida não é do seu acesso, ou a empresa não é a da sessão');
const E404 = errorEnvelope(404, ['REPORT_DEFINITION_NOT_FOUND', 'REPORT_VIEW_NOT_FOUND', 'REPORT_NOT_FOUND'], 'Não encontrado nesta empresa (ou privado de outra pessoa): a mesma resposta');
const E409 = errorEnvelope(409, ['REPORT_IDEMPOTENCY_CONFLICT', 'REPORT_CONCURRENT_UPDATE', 'REPORT_PREVIEW_STALE', 'REPORT_NAME_TAKEN', 'REPORT_VIEW_DEFINITION_PRIVATE'],
  'Chave reusada com outro corpo, versão velha, prévia velha, nome repetido ou visão de relatório ainda privado');
const E422 = errorEnvelope(422, ['REPORT_PERIOD_INVALID', 'REPORT_PERIOD_TOO_LONG'], 'Período impossível ou longo demais');
const E503 = errorEnvelope(503, ['REPORT_TIMEOUT', 'AUDIT_WRITE_FAILED'], 'O relatório demorou demais, ou a trilha de auditoria não respondeu (nada foi gravado)');
const security = [{ bearerAuth: [] }];
const tags = ['Relatórios'];
const params = { type: 'object', properties: { id: { type: 'string' } } } as const;
const read = { 200: ok('Leitura'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 };
/** Lista sem id, período nem definição: nada a validar além da sessão, da empresa e do perfil (FIX-F6-W4). */
const list = { 200: ok('Leitura'), 401: E401, 403: E403 };
const write = { 200: ok('O mesmo de antes (repetição)'), 201: ok('Gravado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schema = (summary: string, description: string, response: Record<number, unknown>, withParams = false) => ({
  tags, security, summary, description, response, ...(withParams ? { params } : {}),
});

/* ------------------------------------------------------------------------------------------------
 * Acesso no preValidation (antes do corpo)
 * ---------------------------------------------------------------------------------------------- */

type Permission = 'workspace:data:read' | 'workspace:data:write';

function requestedCompanyId(query: unknown): string | undefined {
  if (typeof query !== 'object' || query === null) return undefined;
  const value = (query as Record<string, unknown>).companyId;
  if (value === undefined) return undefined;
  return Array.isArray(value) ? String(value[0] ?? '') : String(value);
}

/** Sessão (401) → empresa ativa da sessão (403) → RBAC (403). Lê só o `companyId` da consulta. */
function sessionOf(request: FastifyRequest, permission: Permission): void {
  requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, requestedCompanyId(request.query));
  requirePermission(request, permission, { ...scope, scope: 'company' });
}

/** O papel da pessoa grava nesta empresa? A MESMA pergunta das rotas de escrita, sem recusar o pedido (só para `capabilities`). */
function canWrite(request: FastifyRequest): boolean {
  try {
    sessionOf(request, 'workspace:data:write');
    return true;
  } catch (error) {
    if ((error as { statusCode?: unknown })?.statusCode === 403) return false;
    throw error;
  }
}

const reportsFirst = (action: AccessAction, permission: Permission) => async (request: FastifyRequest): Promise<void> => {
  sessionOf(request, permission);
  await requireAccess(request, { resource: 'reports', action });
};

/** Compartilhar: relatórios: editar SEM "só os seus" (R-F6-01) — 403 ACCESS_OWN_ONLY para financeiro e contador, antes do corpo. */
const shareFirst = async (request: FastifyRequest): Promise<void> => {
  sessionOf(request, 'workspace:data:write');
  const access = await requireAccess(request, { resource: 'reports', action: 'edit' });
  assertReportsShare({ actorId: request.actor?.id ?? '', access });
};

const idOf = (request: FastifyRequest): string => {
  const id = (request.params as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : '';
};

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerReportsBuilderRoutes(app: FastifyInstance, dependencies: ReportsBuilderPluginDependencies = {}): Promise<void> {
  const definitionsRepository = dependencies.definitions ?? postgresDefinitionsRepository(app.database);
  const viewsRepository = dependencies.views ?? postgresViewsRepository(app.database);
  const datasets = dependencies.datasets ?? REPORT_DATASETS;
  const reports = dependencies.reports ?? REPORTS_LIBRARY;
  const executor = dependencies.executor ?? postgresReportReadExecutor(app.database);
  const now = dependencies.now ?? (() => new Date());
  const timeZoneOf = dependencies.timeZoneOf ?? postgresCompanyTimeZone(app.database);
  const sink = dependencies.audit ?? auditSinkOf(app);
  const metricLookup = metricLookupOf([...(dependencies.metricCatalog ?? METRIC_CATALOG), ...CONSTRUTOR_METRICS]);
  const timeout = dependencies.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: dependencies.statementTimeoutMs };
  const moduleEnabled = dependencies.moduleEnabled ?? (async (scope: { tenantId: string; companyId: string }, moduleId: string) => {
    try {
      await app.workspaceModuleAccess.assertEnabled(scope, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      // Módulo desligado, fora da licença ou do plano (4xx): o conjunto/relatório some. Falha do banco (5xx) sobe.
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  });
  const datasetEnabled = async (scope: ReportScope, dataset: Dataset): Promise<boolean> => {
    const moduleId = DATASET_WORKSPACE_MODULE[dataset.module];
    return moduleId !== undefined && moduleEnabled(scope, moduleId);
  };

  const run = { executor, now, metricLookup, ...timeout };
  const definitions = new ReportDefinitionsService<unknown>({
    repository: definitionsRepository, datasets, now, run, datasetEnabled, ...(dependencies.newId ? { newId: dependencies.newId } : {}),
  });
  const views = new ReportViewsService<unknown>({
    repository: viewsRepository, definitions, now, library: { reports, moduleEnabled }, run: { executor, metricLookup, ...timeout },
    ...(dependencies.newId ? { newId: dependencies.newId } : {}),
  });

  const sends = dependencies.sends ?? (definitionsRepository.persistent
    ? { backend: postgresReportScheduleBackend(app.database), requesterAccess: postgresRequesterAccess(postgresReportExportBackend(app.database), app.access) } : null);
  const definitionSource = definitionExportResolver({ repository: definitionsRepository, workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module], datasets });
  /** Editar devolve o relatório compartilhado a privado (R-F6-19): o que acontece com os envios dele, só para quem pode editar. */
  const sendImpactOf = async (scope: ReportScope, definition: DefinitionView, canEdit: boolean) => (sends && canEdit && definition.visibility === 'empresa'
    ? definitionSendImpact({ ...sends, reports: [], definitions: definitionSource }, { tenantId: scope.tenantId, companyId: scope.companyId }, definition, { timeZone: scope.timeZone, now: now() }) : null);

  const scopeOf = (request: FastifyRequest): Promise<ReportScope> => buildReportScope(request, { now, timeZoneOf });
  /** A trilha na MESMA transação do repositório (Postgres) ou direta (memória); sem trilha, nada é gravado. */
  const actorOf = (request: FastifyRequest, scope: ReportScope, persistent: boolean): ReportActor => ({
    scope,
    audit: async (event, tx) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, persistent ? tx as DatabaseTransaction : undefined);
    },
  });
  const created = (replayed: boolean) => (replayed ? 200 : 201);
  /** Todo item sai com `capabilities` (JUNCAO-W6, F2B): a tela mostra o botão que o servidor aceita, sem refazer a regra. */
  const definitionOf = (request: FastifyRequest, scope: ReportScope) => {
    const opens = definitions.openChecker(scope);
    return async <T extends { definition: DefinitionView }>(result: T) => (
      { ...result, definition: { ...result.definition, capabilities: definitionCapabilities(scope, result.definition, { canWrite: canWrite(request), opens: await opens(result.definition.definition) }) } });
  };
  const viewOf = (request: FastifyRequest, scope: ReportScope) => {
    const opens = views.openChecker(scope);
    return async <T extends { view: ViewOutput }>(result: T) => (
      { ...result, view: { ...result.view, capabilities: viewCapabilities(scope, result.view, { canWrite: canWrite(request), opens: await opens(result.view.target) }) } });
  };
  /** O que a pessoa pode criar: relatório personalizado exige ao menos um conjunto de dados ao alcance dela (J2-D26). */
  const listCapabilitiesOf = (request: FastifyRequest, scope: ReportScope) => reportListCapabilities(scope, canWrite(request), async () => (await definitions.availableDatasets(scope)).length > 0);

  /* Conjuntos ---------------------------------------------------------------------------------- */

  app.get('/api/reports/datasets', {
    schema: schema('Conjuntos de dados do construtor', 'Os conjuntos que o perfil pode usar e com o módulo ligado: dimensões, medidas (com a métrica do catálogo) e filtros em lista fechada. Nada de SQL.', list),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => {
    return successResponse({ items: await definitions.availableDatasets(await scopeOf(request)) }, request.id);
  });

  /* Definições --------------------------------------------------------------------------------- */

  app.post('/api/reports/definitions/preview', {
    schema: schema('Pré-visualiza um relatório personalizado', 'Corpo { definition, page?, pageSize? }. Executa sem salvar, com o acesso de quem pede. Devolve { report: ReportResult }.', read),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => successResponse({ report: await definitions.preview(await scopeOf(request), request.body) }, request.id));

  app.post('/api/reports/definitions', {
    schema: schema('Cria um relatório personalizado', 'Corpo { name (1–120), description?, definition, idempotencyKey? (16–128) }. Nasce privado com a versão 1. Mesma chave e corpo → 200 replayed.', write),
    preValidation: reportsFirst('create', 'workspace:data:write'),
  }, async (request, reply) => {
    const scope = await scopeOf(request);
    const result = await definitionOf(request, scope)(await definitions.create(actorOf(request, scope, definitionsRepository.persistent), request.body));
    return reply.status(created(result.replayed)).send(successResponse(result, request.id));
  });

  app.get('/api/reports/definitions', {
    schema: schema('Relatórios personalizados', 'Os próprios (privados e compartilhados) e os compartilhados com a empresa, sem os arquivados. Cada item traz capabilities { open, edit, archive, share } e a lista, capabilities { create, saveView }: o que esta pessoa pode fazer agora. open = abre e exporta os dados; sem ele, edit e share também são falsos. createBlocked "sem_fonte" = criaria, mas não tem nenhum conjunto de dados ao alcance.', list),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => {
    const scope = await scopeOf(request);
    const withCapabilities = definitionOf(request, scope);
    const items = [];
    for (const definition of await definitions.list(scope)) items.push((await withCapabilities({ definition })).definition);
    return successResponse({ items, ...await listCapabilitiesOf(request, scope) }, request.id);
  });

  app.get('/api/reports/definitions/:id', {
    schema: schema('Um relatório personalizado', 'Privado de outra pessoa, arquivado ou de outra empresa → o mesmo 404. Compartilhado e aberto por quem pode editar traz sendImpact { schedules, recipients, suspended, message }: os envios agendados dele e quantos destinatários deixam de receber se a edição for salva (volta a privado); sem envio → null.', read, true),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => {
    const scope = await scopeOf(request);
    const { definition } = await definitionOf(request, scope)({ definition: await definitions.get(scope, idOf(request)) });
    return successResponse({ definition: { ...definition, sendImpact: await sendImpactOf(scope, definition, definition.capabilities.edit) } }, request.id);
  });

  app.patch('/api/reports/definitions/:id', {
    schema: schema('Altera um relatório personalizado', 'Corpo { expectedVersion, name?, description?, definition? }. Grava a versão nova; volta para privado; versão velha → 409.', write, true),
    preValidation: reportsFirst('edit', 'workspace:data:write'),
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await definitionOf(request, scope)(await definitions.edit(actorOf(request, scope, definitionsRepository.persistent), idOf(request), request.body)), request.id);
  });

  app.delete('/api/reports/definitions/:id', {
    schema: schema('Arquiva um relatório personalizado', 'Nada é apagado; arquivar de novo devolve o mesmo (replayed).', write, true),
    preValidation: reportsFirst('delete', 'workspace:data:write'),
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await definitionOf(request, scope)(await definitions.archive(actorOf(request, scope, definitionsRepository.persistent), idOf(request))), request.id);
  });

  app.get('/api/reports/definitions/:id/run', {
    schema: schema('Executa um relatório personalizado', 'Consulta: page, pageSize (1–500). Roda com o acesso de quem abre numa transação só de leitura. Devolve { definition, report }.', read, true),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await definitionOf(request, scope)(await definitions.run(scope, idOf(request), request.query)), request.id);
  });

  app.post('/api/reports/definitions/:id/share/preview', {
    schema: schema('Prévia do compartilhamento com a empresa', 'Só dono e administrador. Devolve { preview, previewHash }: o que vai (só a configuração) e para quem.', write, true),
    preValidation: shareFirst,
  }, async (request) => successResponse(await definitions.sharePreview(await scopeOf(request), idOf(request)), request.id));

  app.post('/api/reports/definitions/:id/share', {
    schema: schema('Compartilha com a empresa', 'Corpo { previewHash }. Mudou depois da prévia → 409 REPORT_PREVIEW_STALE. Só dono e administrador.', write, true),
    preValidation: shareFirst,
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await definitionOf(request, scope)(await definitions.share(actorOf(request, scope, definitionsRepository.persistent), idOf(request), request.body)), request.id);
  });

  /* Visões ------------------------------------------------------------------------------------- */

  app.get('/api/reports/views', {
    schema: schema('Visões salvas', 'As próprias e as compartilhadas com a empresa, sem as arquivadas. Cada item traz capabilities { open, edit, archive, share } e a lista, capabilities { create, saveView }: o que esta pessoa pode fazer agora. open = abre e exporta os dados; sem ele, edit e share também são falsos. createBlocked "sem_fonte" = criaria, mas não tem nenhum conjunto de dados ao alcance.', list),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => {
    const scope = await scopeOf(request);
    const withCapabilities = viewOf(request, scope);
    const items = [];
    for (const view of await views.list(scope)) items.push((await withCapabilities({ view })).view);
    return successResponse({ items, ...await listCapabilitiesOf(request, scope) }, request.id);
  });

  app.post('/api/reports/views', {
    schema: schema('Salva uma visão', 'Corpo { name, target: { kind: biblioteca, reportKey } | { kind: personalizado, definitionId }, filters, comparison?, idempotencyKey? }. Nasce privada.', write),
    preValidation: reportsFirst('view', 'workspace:data:write'),
  }, async (request, reply) => {
    const scope = await scopeOf(request);
    const result = await viewOf(request, scope)(await views.create(actorOf(request, scope, viewsRepository.persistent), request.body));
    return reply.status(created(result.replayed)).send(successResponse(result, request.id));
  });

  app.patch('/api/reports/views/:id', {
    schema: schema('Altera uma visão salva', 'Corpo { expectedVersion, name?, filters?, comparison? }. Volta para privada; versão velha → 409.', write, true),
    preValidation: reportsFirst('view', 'workspace:data:write'),
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await viewOf(request, scope)(await views.edit(actorOf(request, scope, viewsRepository.persistent), idOf(request), request.body)), request.id);
  });

  app.delete('/api/reports/views/:id', {
    schema: schema('Arquiva uma visão salva', 'Nada é apagado; arquivar de novo devolve o mesmo (replayed).', write, true),
    preValidation: reportsFirst('view', 'workspace:data:write'),
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await viewOf(request, scope)(await views.archive(actorOf(request, scope, viewsRepository.persistent), idOf(request))), request.id);
  });

  app.get('/api/reports/views/:id/run', {
    schema: schema('Abre uma visão salva', 'Consulta: page, pageSize, cursor (o page.nextCursor da página anterior, nas listas de detalhe). Roda com o acesso de QUEM ABRE (compartilhar não empresta permissão). Devolve { view, report }.', read, true),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await viewOf(request, scope)(await views.run(scope, idOf(request), request.query)), request.id);
  });

  app.post('/api/reports/views/:id/share/preview', {
    schema: schema('Prévia do compartilhamento da visão', 'Só dono e administrador; a visão de personalizado exige o relatório já da empresa. Devolve { preview, previewHash }.', write, true),
    preValidation: shareFirst,
  }, async (request) => successResponse(await views.sharePreview(await scopeOf(request), idOf(request)), request.id));

  app.post('/api/reports/views/:id/share', {
    schema: schema('Compartilha a visão com a empresa', 'Corpo { previewHash }. Mudou depois da prévia → 409 REPORT_PREVIEW_STALE.', write, true),
    preValidation: shareFirst,
  }, async (request) => {
    const scope = await scopeOf(request);
    return successResponse(await viewOf(request, scope)(await views.share(actorOf(request, scope, viewsRepository.persistent), idOf(request), request.body)), request.id);
  });
}
