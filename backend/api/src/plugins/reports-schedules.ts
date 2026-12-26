import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { REPORT_DATASETS } from '../reports/builder/datasets/index.js';
import { buildReportScope, postgresCompanyTimeZone } from '../reports/engine/index.js';
import { postgresReportExportBackend } from '../reports/export/export.repository.js';
import { postgresRequesterAccess } from '../reports/export/requester-access.js';
import { REPORTS_LIBRARY } from '../reports/library/index.js';
import { ReportScheduleService, assertReportsAuthorize, postgresReportScheduleBackend } from '../reports/schedules/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { DATASET_WORKSPACE_MODULE } from './reports-builder.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AnyLibraryReport, ReportScope, ReportScopeDependencies } from '../reports/engine/index.js';
import type { DefinitionExportResolver, RequesterAccessResolver } from '../reports/export/export.service.js';
import type { ReportScheduleBackend, ScheduleContext } from '../reports/schedules/index.js';

/**
 * F6-E1 (REQ-F6-018, REQ-F6-019, REQ-F6-022, REQ-F6-030; ADR-0009 §2.9): envios agendados de relatórios.
 *
 *   POST   /api/reports/schedules                              relatórios: criar      nasce aguardando autorização (idempotente)
 *   GET    /api/reports/schedules                              relatórios: ver        os próprios + os que recebe; quem autoriza, todos
 *   GET    /api/reports/schedules/:id                          relatórios: ver        senão → o mesmo 404
 *   PATCH  /api/reports/schedules/:id                          relatórios: editar     "só os seus"; volta a aguardar autorização
 *   DELETE /api/reports/schedules/:id                          relatórios: excluir    "só os seus"; encerra
 *   POST   /api/reports/schedules/:id/authorization/preview    relatórios: autorizar  sem "só os seus" (dono e administrador)
 *   POST   /api/reports/schedules/:id/authorize                idem, com previewHash (mudou → 409 REPORT_PREVIEW_STALE)
 *   POST   /api/reports/schedules/:id/pause | resume           o dono do agendamento ou quem autoriza
 *   GET    /api/reports/schedules/:id/deliveries               entregas, paginado; quem só recebe vê as suas
 *
 * Tudo que nega decide no `preValidation`, antes do corpo. Nenhuma rota envia e-mail: quem envia é a rotina
 * `envio-agendado-relatorios` do `worker:relatorios`. Junção: `app.ts` chama `registerReportsSchedulesRoutes(app, …)` depois de
 * `registerReportsExportsRoutes`, com o mesmo resolvedor de relatório personalizado.
 */
export type ReportsSchedulesPluginDependencies = {
  /** Relatórios da biblioteca. Padrão: `REPORTS_LIBRARY`. */
  reports?: readonly AnyLibraryReport[];
  /** Agendamentos. Padrão: Postgres. */
  backend?: ReportScheduleBackend<unknown>;
  /** Relatório personalizado como fonte (o resolvedor da D1). Sem ele → 404. */
  definitions?: DefinitionExportResolver;
  /** O acesso atual de cada destinatário, para a prévia da autorização. Padrão: Postgres; com agendamentos de teste, a prévia não confere. */
  requesterAccess?: RequesterAccessResolver;
  now?: () => Date;
  timeZoneOf?: ReportScopeDependencies['timeZoneOf'];
  moduleEnabled?: (scope: { tenantId: string; companyId: string }, moduleId: string) => Promise<boolean>;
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
const E400 = errorEnvelope(400, ['REPORT_SCHEDULE_REQUEST_INVALID', 'REPORT_EXPORT_FORMAT_INVALID', 'REPORT_QUERY_INVALID', 'REPORT_PAGE_INVALID'], 'Pedido, formato, filtro ou página fora do formato');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil não permite a ação (autorizar é só do dono e do administrador), o envio é de outra pessoa, ou a empresa não é a da sessão');
const E404 = errorEnvelope(404, ['REPORT_SCHEDULE_NOT_FOUND', 'REPORT_NOT_FOUND'], 'Envio ou relatório inexistente, sem acesso ou de outra empresa (a mesma resposta)');
const E409 = errorEnvelope(409, ['REPORT_PREVIEW_STALE', 'REPORT_SCHEDULE_STATE_INVALID', 'REPORT_CONCURRENT_UPDATE', 'REPORT_IDEMPOTENCY_CONFLICT'],
  'Prévia velha, situação que não permite a ação, versão velha ou chave reusada com outro corpo');
const E422 = errorEnvelope(422, ['REPORT_SCHEDULE_RECIPIENT_INVALID', 'REPORT_SCHEDULE_RECIPIENTS_LIMIT', 'REPORT_PERIOD_INVALID', 'REPORT_PERIOD_TOO_LONG'],
  'Destinatário que não é membro ativo, menos de 1 ou mais de 20 destinatários, ou período inválido');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu: nada foi gravado');

const security = [{ bearerAuth: [] }];
const tags = ['Relatórios'];
const params = { type: 'object', properties: { id: { type: 'string' } } } as const;
const read = { 200: ok('Leitura'), 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('{ schedule, replayed? }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const schema = (summary: string, description: string, response: Record<number, unknown>, withId = true) => ({ tags, security, summary, description, response, ...(withId ? { params } : {}) });

const BODY = 'Corpo: { name (1–120), source: { kind: "biblioteca", reportKey } | { kind: "personalizado", definitionId }, format: "csv" | "xlsx" | "pdf", filters?: { preset, granularity, ...filtros do relatório }, '
  + 'frequency: "diaria" | "semanal" | "mensal", weekday? (1 = segunda a 7 = domingo; só na semanal), monthDay? (1–28; só na mensal), localTime "HH:MM", recipients: ids de 1 a 20 membros ativos, idempotencyKey? (16–128) }.';

/* ------------------------------------------------------------------------------------------------
 * Acesso no preValidation (antes do corpo)
 * ---------------------------------------------------------------------------------------------- */

type Permission = 'workspace:data:read' | 'workspace:data:write';

/** Sessão (401) → empresa ativa da sessão (403) → RBAC (403). Lê só o `companyId` da consulta. */
function sessionOf(request: FastifyRequest, permission: Permission): void {
  requireAuthentication(request);
  const requested = (request.query as Record<string, unknown> | undefined)?.companyId;
  const companyId = requested === undefined ? undefined : String(Array.isArray(requested) ? requested[0] ?? '' : requested);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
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

/** Autorizar: relatórios: autorizar SEM "só os seus" (R-F6-01). */
const authorizeFirst = async (request: FastifyRequest): Promise<void> => {
  sessionOf(request, 'workspace:data:write');
  const access = await requireAccess(request, { resource: 'reports', action: 'approve' });
  assertReportsAuthorize({ actorId: request.actor?.id ?? '', access });
};

const operateFirst = async (request: FastifyRequest): Promise<void> => {
  sessionOf(request, 'workspace:data:write');
  await requireAnyAccess(request, [{ resource: 'reports', action: 'edit' }, { resource: 'reports', action: 'approve' }]);
};

const idOf = (request: FastifyRequest): string => {
  const id = (request.params as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id.toLowerCase() : '';
};

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerReportsSchedulesRoutes(app: FastifyInstance, dependencies: ReportsSchedulesPluginDependencies = {}): Promise<void> {
  const now = dependencies.now ?? (() => new Date());
  const timeZoneOf = dependencies.timeZoneOf ?? postgresCompanyTimeZone(app.database);
  const moduleEnabled = dependencies.moduleEnabled ?? (async (scope: { tenantId: string; companyId: string }, moduleId: string) => {
    try {
      await app.workspaceModuleAccess.assertEnabled(scope, moduleId, { requireExternalReadiness: false });
      return true;
    } catch (error) {
      // Módulo desligado, fora da licença ou do plano (4xx): o relatório some. Falha do banco (5xx) sobe.
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      throw error;
    }
  });
  const requesterAccess = dependencies.requesterAccess ?? (dependencies.backend ? undefined : postgresRequesterAccess(postgresReportExportBackend(app.database), app.access));
  /** O relatório personalizado também é fonte: basta um conjunto do construtor com acesso e módulo ligado para a pessoa ter o que agendar. */
  const hasDataset = async (scope: ReportScope): Promise<boolean> => {
    for (const dataset of REPORT_DATASETS) {
      const moduleId = DATASET_WORKSPACE_MODULE[dataset.module];
      if (moduleId !== undefined && dataset.access(scope.actorId, scope.access).allowed && await moduleEnabled(scope, moduleId)) return true;
    }
    return false;
  };
  const service = new ReportScheduleService<unknown>({
    backend: dependencies.backend ?? postgresReportScheduleBackend(app.database), reports: dependencies.reports ?? REPORTS_LIBRARY, clock: now, moduleEnabled,
    ...(dependencies.definitions ? { definitions: dependencies.definitions, hasDataset } : {}), ...(requesterAccess ? { requesterAccess } : {}),
  });
  const sink = auditSinkOf(app);
  const contextOf = async (request: FastifyRequest): Promise<ScheduleContext> => ({ scope: await buildReportScope(request, { now, timeZoneOf }), audit: { sink, request }, canWrite: canWrite(request) });

  app.post('/api/reports/schedules', {
    schema: schema('Cria um envio agendado', `${BODY} Nasce aguardando autorização; nada é enviado antes dela. Mesma chave e corpo → 200 replayed.`, { ...write, 201: ok('{ schedule, replayed: false }') }, false),
    preValidation: reportsFirst('create', 'workspace:data:write'),
  }, async (request, reply) => {
    const result = await service.create(await contextOf(request), request.body);
    return reply.code(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.get('/api/reports/schedules', {
    schema: schema('Envios agendados', 'Os próprios e aqueles de que a pessoa é destinatária; relatórios: autorizar → todos da empresa. Traz a situação (inclusive suspenso, com o motivo). Cada item traz capabilities { edit, authorize, pause, resume, close } e a lista capabilities { create }: o que as rotas aceitam desta pessoa agora. createBlocked "sem_fonte" = criaria, mas não tem nenhum relatório nem conjunto de dados ao alcance.', read, false),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => successResponse(await service.list(await contextOf(request)), request.id));

  app.get('/api/reports/schedules/:id', {
    schema: schema('Um envio agendado', 'De outra pessoa (sem ser destinatária nem autorizar) ou de outra empresa → o mesmo 404.', read),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => successResponse(await service.get(await contextOf(request), idOf(request)), request.id));

  app.patch('/api/reports/schedules/:id', {
    schema: schema('Altera um envio agendado', 'Corpo { expectedVersion, name?, format?, filters?, frequency?, weekday?, monthDay?, localTime?, recipients?, definitionVersion? }. A fonte não muda. '
      + 'Grava versão nova e volta a aguardar autorização.', write),
    preValidation: reportsFirst('edit', 'workspace:data:write'),
  }, async (request) => successResponse(await service.edit(await contextOf(request), idOf(request), request.body), request.id));

  app.delete('/api/reports/schedules/:id', {
    schema: schema('Encerra um envio agendado', 'Definitivo; nada é apagado. Encerrar de novo devolve o mesmo (replayed).', write),
    preValidation: reportsFirst('delete', 'workspace:data:write'),
  }, async (request) => successResponse(await service.close(await contextOf(request), idOf(request)), request.id));

  app.post('/api/reports/schedules/:id/authorization/preview', {
    schema: schema('Prévia da autorização', 'Só dono e administrador. Devolve { previewHash, resumo: fonte, filtros, formato, frequência, próximas 3 ocorrências, destinatários (semAcesso: com o acesso de agora não receberia) e semAcesso { quantidade, mensagem } | null }. O aviso não impede autorizar.', write),
    preValidation: authorizeFirst,
  }, async (request) => successResponse(await service.authorizationPreview(await contextOf(request), idOf(request)), request.id));

  app.post('/api/reports/schedules/:id/authorize', {
    schema: schema('Autoriza o envio agendado', 'Corpo { previewHash }. Mudou depois da prévia → 409 REPORT_PREVIEW_STALE. Só dono e administrador.', write),
    preValidation: authorizeFirst,
  }, async (request) => successResponse(await service.authorize(await contextOf(request), idOf(request), request.body), request.id));

  app.post('/api/reports/schedules/:id/pause', {
    schema: schema('Pausa o envio agendado', 'O dono do agendamento ou quem autoriza.', write), preValidation: operateFirst,
  }, async (request) => successResponse(await service.pause(await contextOf(request), idOf(request)), request.id));

  app.post('/api/reports/schedules/:id/resume', {
    schema: schema('Retoma o envio agendado', 'Só com a mesma configuração autorizada; editado durante a pausa → 409 (peça nova autorização). O que venceu na pausa não é enviado.', write), preValidation: operateFirst,
  }, async (request) => successResponse(await service.resume(await contextOf(request), idOf(request)), request.id));

  app.get('/api/reports/schedules/:id/deliveries', {
    schema: schema('Entregas do envio agendado', 'Consulta: page, pageSize (1–100). Situações: enviada, pulada (sem_acesso, sem_provedor, sem_contato, ocorrencia_perdida), falhou e incerta (nunca reenviada). '
      + 'Quem só recebe vê só as próprias.', { ...read, 400: E400 }),
    preValidation: reportsFirst('view', 'workspace:data:read'),
  }, async (request) => successResponse(await service.deliveries(await contextOf(request), idOf(request), (request.query ?? {}) as Record<string, unknown>), request.id));
}
