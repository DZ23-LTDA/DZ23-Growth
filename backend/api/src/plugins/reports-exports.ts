import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../access-control/require-access.js';
import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { ReportEngineError, buildReportScope, metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, reportSessionOf } from '../reports/engine/index.js';
import { postgresExportCompanyName, postgresReportExportBackend } from '../reports/export/export.repository.js';
import { ReportExportService, ReportExportServiceError } from '../reports/export/export.service.js';
import { reportDeniedMessage } from '../reports/library/denied-message.js';
import { REPORTS_LIBRARY } from '../reports/library/index.js';
import { buildContentDisposition } from '../storage/validation/file-content-validation.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MetricDefinition } from '../../../shared/src/report-metric.types.js';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { FileSource } from '../function-catalog/private-links.js';
import type { AnyLibraryReport, ReportReadExecutor, ReportScopeDependencies } from '../reports/engine/index.js';
import type { ReportExportBackend } from '../reports/export/export.repository.js';
import type { DefinitionExportResolver, ExportContext, ExportSourceRef, ReportExportServiceDeps, ReportExportStorage } from '../reports/export/export.service.js';

/**
 * F6-D2 (REQ-F6-014, REQ-F6-016, REQ-F6-017, REQ-F6-030, REQ-F6-037, REQ-F6-054): exportação de relatórios.
 *
 *   GET  /api/reports/library/:key/export?format=csv|xlsx|pdf&...   na hora (até 5.000 linhas; acima → 422 REPORT_EXPORT_TOO_LARGE_SYNC)
 *   GET  /api/reports/definitions/:id/export?format=...          relatório personalizado (D1; junção do resolvedor)
 *   POST /api/reports/exports                                     pedido em segundo plano (202, idempotente)
 *   GET  /api/reports/exports                                     as próprias (relatórios: autorizar → todas da empresa)
 *   GET  /api/reports/exports/:id                                 detalhe (de outra pessoa/empresa → o mesmo 404)
 *   GET  /api/reports/exports/:id/download                        302 para a URL assinada de 5 min, depois de conferir o acesso de novo;
 *                                                                 `?modo=link` devolve a mesma URL em JSON (a tela: o fetch não segue o 302 para outra origem)
 *
 * Ordem (ADR-0009 §2.6), no `preValidation`, ANTES de ler consulta/corpo: sessão (401) → empresa ativa da sessão
 * (`companyId` de outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC de leitura → relatórios: ver (403). Na biblioteca,
 * ainda no `preValidation`: chave desconhecida, sem a ação na fonte ou de módulo desligado → o MESMO 404 REPORT_NOT_FOUND;
 * fonte restrita → 403 com o código. Depois: consulta/corpo (400/422) → serviço. Exportar e baixar gravam trilha com hash e
 * sem conteúdo. Junção: `app.ts` chama `registerReportsExportsRoutes(app, reportsExports)` depois de `registerAccessControl`.
 */
export interface ReportFiles {
  /** A pessoa, como está AGORA, ainda alcança o relatório deste arquivo? (F7-FIX-K4) */
  mayOpen(person: { scope: { tenantId: string; companyId: string }; actorId: string; access: EffectiveAccess; businessUnitIds: readonly string[]; isOwner: boolean }, source: FileSource): Promise<boolean>;
}
declare module 'fastify' {
  interface FastifyInstance { reportFiles: ReportFiles }
}

export type ReportsExportsPluginDependencies = {
  /** Relatórios da biblioteca. Padrão: `REPORTS_LIBRARY`. */
  reports?: readonly AnyLibraryReport[];
  /** Pedidos de exportação. Padrão: Postgres (`report_exports`). */
  backend?: ReportExportBackend<unknown>;
  /** Armazenamento. Padrão: `app.storage` (S3/MinIO da F0); sem ele, toda exportação responde 503. */
  storage?: ReportExportStorage;
  /** Transação de leitura do motor. Padrão: Postgres. */
  executor?: ReportReadExecutor;
  now?: () => Date;
  timeZoneOf?: ReportScopeDependencies['timeZoneOf'];
  moduleEnabled?: (scope: { tenantId: string; companyId: string }, moduleId: string) => Promise<boolean>;
  metricCatalog?: readonly MetricDefinition[];
  /** Relatório personalizado como fonte (junção da D1). Sem ele, `/definitions/:id/export` → 404. */
  definitions?: DefinitionExportResolver;
  /** Nome da empresa no cabeçalho do PDF. Padrão: Postgres, na transação do relatório (com `executor` trocado, nenhum). */
  companyName?: ReportExportServiceDeps<unknown>['companyName'];
  statementTimeoutMs?: number;
};

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify só descreve; quem valida é o serviço, depois do acesso)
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
const FILE = {
  description: 'Arquivo (CSV: text/csv com BOM, separador ";" e CRLF; XLSX: planilha; PDF: A4 paisagem). Cabeçalhos: content-disposition (anexo), x-dz23-export-id e x-dz23-export-sha256.',
  content: {
    'text/csv': { schema: { type: 'string' } },
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { schema: { type: 'string', format: 'binary' } },
    'application/pdf': { schema: { type: 'string', format: 'binary' } },
  },
} as const;
const LINK = {
  description: '{ url, expiresInSeconds, expiresAt }: o link assinado e quando ele vence (só com ?modo=link)', type: 'object', additionalProperties: true,
} as const;
const E400 = errorEnvelope(400, ['REPORT_EXPORT_FORMAT_INVALID', 'REPORT_EXPORT_REQUEST_INVALID', 'REPORT_QUERY_INVALID', 'REPORT_PAGE_INVALID'],
  'Formato fora da lista (csv | xlsx | pdf), pedido ou filtro fora do formato');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'Sem relatórios: ver, fonte restrita, acesso ao relatório perdido (no download) ou empresa que não é a da sessão');
const E404 = errorEnvelope(404, ['REPORT_NOT_FOUND', 'REPORT_EXPORT_NOT_FOUND'], 'Relatório ou exportação inexistente, de outra pessoa ou de outra empresa (a mesma resposta)');
const E409 = errorEnvelope(409, ['REPORT_IDEMPOTENCY_CONFLICT', 'REPORT_EXPORT_NOT_READY'], 'Chave de repetição usada noutro pedido, ou arquivo ainda não pronto');
const E410 = errorEnvelope(410, ['REPORT_EXPORT_EXPIRED'], 'O arquivo venceu (7 dias)');
const E422 = errorEnvelope(422, ['REPORT_EXPORT_TOO_LARGE_SYNC', 'REPORT_PERIOD_INVALID', 'REPORT_PERIOD_TOO_LONG', 'REPORT_VALUE_UNSAFE', 'REPORT_EXPORT_CELL_TYPE'],
  'Mais de 5.000 linhas na hora (peça em segundo plano), período inválido ou longo demais, ou valor que não cabe no arquivo');
const E503 = errorEnvelope(503, ['REPORT_EXPORT_STORAGE_UNAVAILABLE', 'REPORT_TIMEOUT', 'AUDIT_WRITE_FAILED'], 'Armazenamento ou trilha fora do ar, ou relatório demorado demais: nada foi exportado');
const security = [{ bearerAuth: [] }];
const tags = ['Relatórios'];
const keyParams = { type: 'object', properties: { key: { type: 'string' } } } as const;
const idParams = { type: 'object', properties: { id: { type: 'string' } } } as const;
const SYNC = 'Consulta: format (csv | xlsx | pdf) e os mesmos filtros da execução do relatório (preset, from, to, granularity e os do relatório; '
  + 'página e comparação são ignoradas: o arquivo leva todas as linhas do período). Até 5.000 linhas; acima → 422 REPORT_EXPORT_TOO_LARGE_SYNC com a próxima ação. '
  + 'Grava a exportação (7 dias) e a trilha reports.export.created com o SHA-256 do arquivo, sem conteúdo.';

const schemas = {
  libraryExport: {
    tags, security, params: keyParams, summary: 'Exporta um relatório da biblioteca na hora', description: SYNC,
    response: { 200: FILE, 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
  },
  definitionExport: {
    tags, security, params: idParams, summary: 'Exporta um relatório personalizado na hora', description: SYNC,
    response: { 200: FILE, 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
  },
  request: {
    tags, security, summary: 'Pede uma exportação em segundo plano',
    description: 'Corpo: { source: { kind: "biblioteca", reportKey } | { kind: "personalizado", definitionId, definitionVersion? }, format: "csv" | "xlsx" | "pdf", '
      + 'filters?: { preset, from, to, granularity, ...filtros do relatório }, idempotencyKey?: 16–128 }. O período é gravado em datas fixas. Devolve 202 '
      + '{ export, replayed } — a mesma chave com o mesmo corpo devolve o mesmo pedido; com outro corpo → 409. O worker:relatorios gera com o acesso de quem pediu, reconferido.',
    response: { 202: ok('{ export, replayed }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
  },
  list: {
    tags, security, summary: 'Exportações', description: 'As próprias (mais novas primeiro); relatórios: autorizar → todas da empresa. Consulta: limit (1–200, padrão 50). Itens sem a chave do objeto. timeZone é o fuso da empresa, para escrever as datas. Cada item traz capabilities { download } e a lista capabilities { seeAll }: o que as rotas aceitam desta pessoa agora.',
    response: { 200: ok('{ items: ReportExport[], timeZone, capabilities: { seeAll } }'), 401: E401, 403: E403 },
  },
  get: {
    tags, security, params: idParams, summary: 'Uma exportação', description: 'De outra pessoa (sem autorizar) ou de outra empresa → o mesmo 404.',
    response: { 200: ok('{ export }'), 401: E401, 403: E403, 404: E404 },
  },
  download: {
    tags, security, params: idParams, summary: 'Baixa o arquivo de uma exportação',
    description: 'Confere inquilino, empresa, quem pediu (ou autorizar) e o acesso ao relatório DE NOVO; vencido → 410. O acesso de agora tem de cobrir o de quando o arquivo foi gerado (unidades, centros de custo, contas, "só os seus", ver custo); senão 403 ACCESS_SCOPE_DENIED: exporte de novo. Grava reports.export.downloaded e responde 302 para a URL assinada (5 minutos). Consulta: modo=link → a mesma conferência e a mesma trilha, e { url, expiresInSeconds, expiresAt } em JSON (200) para o navegador abrir; outro valor de modo → 400.',
    response: { 200: LINK, 302: { description: 'Redireciona para o arquivo (URL assinada de 5 minutos)', type: 'null' }, 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 410: E410, 503: E503 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

const VIEW_REPORTS: AccessTarget = { resource: 'reports', action: 'view' };
const notFound = (): ReportEngineError => new ReportEngineError('REPORT_NOT_FOUND');

async function accessOf(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

const paramOf = (request: FastifyRequest, name: 'key' | 'id'): string => {
  const value = (request.params as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
};

const unavailableStorage: ReportExportStorage = {
  putObject: async () => { throw new Error('armazenamento não registrado'); },
  deleteObject: async () => { throw new Error('armazenamento não registrado'); },
  createSignedDownloadUrl: async () => { throw new Error('armazenamento não registrado'); },
};

const requestBody = z.object({
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('biblioteca'), reportKey: z.string().min(3).max(61) }).strict(),
    z.object({ kind: z.literal('personalizado'), definitionId: z.string().uuid(), definitionVersion: z.number().int().min(1).optional() }).strict(),
  ]),
  format: z.string().max(10),
  filters: z.record(z.string(), z.union([z.string().max(500), z.array(z.string().max(200)).max(100)])).optional(),
  idempotencyKey: z.string().optional(),
}).strict();

export async function registerReportsExportsRoutes(app: FastifyInstance, dependencies: ReportsExportsPluginDependencies = {}): Promise<void> {
  const reports = [...(dependencies.reports ?? REPORTS_LIBRARY)];
  const now = dependencies.now ?? (() => new Date());
  const timeZoneOf = dependencies.timeZoneOf ?? postgresCompanyTimeZone(app.database);
  const moduleEnabled = dependencies.moduleEnabled ?? (async (scope: { tenantId: string; companyId: string }, moduleId: string) => {
    try {
      await app.workspaceModuleAccess.assertEnabled(scope, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  });
  const storage = dependencies.storage ?? (app.hasDecorator('storage') ? app.storage : unavailableStorage);
  const companyName = dependencies.companyName ?? (dependencies.executor ? undefined : postgresExportCompanyName);
  const service = new ReportExportService<unknown>({
    backend: dependencies.backend ?? postgresReportExportBackend(app.database),
    storage,
    executor: dependencies.executor ?? postgresReportReadExecutor(app.database),
    reports,
    clock: now,
    ...(companyName ? { companyName } : {}),
    moduleEnabled,
    ...(dependencies.metricCatalog ? { metricLookup: metricLookupOf(dependencies.metricCatalog) } : {}),
    ...(dependencies.definitions ? { definitions: dependencies.definitions } : {}),
    ...(dependencies.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: dependencies.statementTimeoutMs }),
  });
  const sink = auditSinkOf(app);
  app.decorate('reportFiles', {
    mayOpen: async ({ scope, actorId, access, businessUnitIds, isOwner }, { kind, ref }) => {
      const reader = reportScopeOf({ ...scope, actorId, access, memberBusinessUnitIds: businessUnitIds, timeZone: await timeZoneOf(scope), now: now(), personIsOwner: isOwner });
      return service.mayOpen({ scope: reader }, kind === 'exportacao' ? { kind, exportId: ref } : kind === 'biblioteca' ? { kind, reportKey: ref } : { kind, definitionId: ref });
    },
  });

  /** O acesso lido no `preValidation` (o mesmo usado depois). */
  const decided = new WeakMap<FastifyRequest, EffectiveAccess>();

  /** Sessão → empresa → RBAC → relatórios: ver (403 antes de ler consulta/corpo). */
  const requireReportsView = async (request: FastifyRequest): Promise<EffectiveAccess> => {
    const session = reportSessionOf(request);
    const access = await accessOf(request);
    const decision = decideAccess(session.actorId, access, VIEW_REPORTS);
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, VIEW_REPORTS));
    decided.set(request, access);
    return access;
  };

  const accessFirst = {
    reportsView: async (request: FastifyRequest) => {
      await requireReportsView(request);
    },
    library: async (request: FastifyRequest) => {
      const access = await requireReportsView(request);
      const actorId = request.actor?.id ?? '';
      const report = reports.find((candidate) => candidate.key === paramOf(request, 'key'));
      if (!report) throw notFound();
      const decision = report.access(actorId, access);
      if (!decision.allowed) {
        if (decision.code === 'ACCESS_ACTION_DENIED') throw notFound();
        throw new AccessDeniedError(decision.code, reportDeniedMessage(report.key, decision.code));
      }
      if (!(await moduleEnabled(reportSessionOf(request).scope, report.module))) throw notFound();
    },
  };

  const contextOf = async (request: FastifyRequest): Promise<ExportContext> => {
    const access = decided.get(request);
    const scope = await buildReportScope(request, { now, timeZoneOf, ...(access ? { accessOf: async () => access } : {}) });
    return { scope, audit: { sink, request } };
  };

  const queryWithoutFormat = (request: FastifyRequest): { format: unknown; query: Record<string, unknown> } => {
    const raw = typeof request.query === 'object' && request.query !== null ? { ...(request.query as Record<string, unknown>) } : {};
    const format = raw.format;
    delete raw.format;
    return { format, query: raw };
  };

  const sendFile = async (request: FastifyRequest, reply: FastifyReply, ref: ExportSourceRef) => {
    const { format, query } = queryWithoutFormat(request);
    const out = await service.exportNow(await contextOf(request), ref, query, format);
    return reply.code(200)
      .header('content-type', out.file.contentType)
      .header('content-disposition', buildContentDisposition(out.file.fileName, 'attachment'))
      .header('cache-control', 'no-store')
      .header('x-dz23-export-id', out.export.id)
      .header('x-dz23-export-sha256', out.export.sha256 ?? '')
      .send(Buffer.from(out.file.body));
  };

  app.get('/api/reports/library/:key/export', { schema: schemas.libraryExport, preValidation: accessFirst.library },
    async (request, reply) => sendFile(request, reply, { kind: 'biblioteca', reportKey: paramOf(request, 'key') }));

  app.get('/api/reports/definitions/:id/export', { schema: schemas.definitionExport, preValidation: accessFirst.reportsView },
    async (request, reply) => sendFile(request, reply, { kind: 'personalizado', definitionId: paramOf(request, 'id') }));

  app.post('/api/reports/exports', { schema: schemas.request, preValidation: accessFirst.reportsView }, async (request, reply) => {
    const parsed = requestBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new ReportExportServiceError('REPORT_EXPORT_REQUEST_INVALID', { issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code })) });
    }
    const body = parsed.data;
    const source: ExportSourceRef = body.source.kind === 'biblioteca'
      ? { kind: 'biblioteca', reportKey: body.source.reportKey }
      : { kind: 'personalizado', definitionId: body.source.definitionId, ...(body.source.definitionVersion === undefined ? {} : { definitionVersion: body.source.definitionVersion }) };
    const result = await service.requestExport(await contextOf(request), {
      source, query: body.filters ?? {}, format: body.format, ...(body.idempotencyKey === undefined ? {} : { idempotencyKey: body.idempotencyKey }),
    });
    return reply.code(202).send(successResponse(result, request.id));
  });

  app.get('/api/reports/exports', { schema: schemas.list, preValidation: accessFirst.reportsView }, async (request) => {
    const limitText = (request.query as Record<string, unknown> | undefined)?.limit;
    const limit = typeof limitText === 'string' && /^\d{1,3}$/u.test(limitText) ? Number(limitText) : undefined;
    return successResponse(await service.list(await contextOf(request), limit === undefined ? {} : { limit }), request.id);
  });

  app.get('/api/reports/exports/:id', { schema: schemas.get, preValidation: accessFirst.reportsView }, async (request) =>
    successResponse(await service.get(await contextOf(request), paramOf(request, 'id')), request.id));

  app.get('/api/reports/exports/:id/download', { schema: schemas.download, preValidation: accessFirst.reportsView }, async (request, reply) => {
    const modo = (request.query as Record<string, unknown> | undefined)?.modo;
    if (modo !== undefined && modo !== 'link') throw new ReportExportServiceError('REPORT_EXPORT_REQUEST_INVALID', { field: 'modo' });
    const opened = await service.download(await contextOf(request), paramOf(request, 'id'));
    if (modo === 'link') {
      return reply.code(200).header('cache-control', 'no-store')
        .send(successResponse({ url: opened.url, expiresInSeconds: opened.expiresInSeconds, expiresAt: opened.expiresAt }, request.id));
    }
    return reply.code(302).header('cache-control', 'no-store').header('location', opened.url).send();
  });
}
