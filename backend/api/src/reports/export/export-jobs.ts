import { DatabaseAccessRepository } from '../../access-control/access.repository.js';
import { AccessService } from '../../access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { DATASET_WORKSPACE_MODULE } from '../../plugins/reports-builder.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { StorageService } from '../../storage/index.js';
import { definitionExportResolver } from '../builder/definition-export.js';
import { postgresReportReadExecutor } from '../engine/index.js';
import { REPORTS_LIBRARY } from '../library/index.js';
import { postgresDefinitionsRepository } from '../views/index.js';
import { postgresExportCompanyName, postgresReportExportBackend } from './export.repository.js';
import { ReportExportService } from './export.service.js';

import type { FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ReportsJob } from '../../scheduler/reports-worker.runtime.js';
import type { ReportExportBackend } from './export.repository.js';
import type { ExportAuditContext, RequesterAccessResolver } from './export.service.js';

/**
 * F6-D2: as rotinas da exportação no `worker:relatorios` (ligadas em `scheduler/reports-jobs.ts`).
 *
 *   exportacoes-pendentes  a cada minuto: gera os pedidos em segundo plano da empresa (até 20 por rodada, um por transação,
 *                          `FOR UPDATE SKIP LOCKED`), com o acesso de quem pediu reconferido no banco na hora.
 *   limpeza-exportacoes    uma vez por dia de negócio, a partir das 03:30 locais: apaga o objeto de cada exportação vencida
 *                          (7 dias), marca `expirado` e grava `reports.export.expired`.
 *
 * Falha que não é do pedido (armazenamento ou banco fora do ar) → `FinanceJobDegradedError`: a saúde degrada e a próxima
 * tentativa espera o intervalo normal (sem laço apertado). Falha do pedido (perdeu o acesso, grande demais) vira `falhou`
 * com o código e não degrada a rotina. Log só com códigos e contagens.
 */
export const REPORTS_PENDING_EXPORTS_JOB = 'exportacoes-pendentes';
export const REPORTS_PENDING_EXPORTS_EVERY_MS = 60_000;
export const REPORTS_EXPORT_CLEANUP_JOB = 'limpeza-exportacoes';
export const REPORTS_EXPORT_CLEANUP_EVERY_MS = 86_400_000;
/** 03:30 no fuso da empresa (minuto do dia). */
export const EXPORT_CLEANUP_NOT_BEFORE_MINUTE = 3 * 60 + 30;

export interface ReportExportJobRuntime {
  service: ReportExportService<unknown>;
  requesterAccess: RequesterAccessResolver;
  /** Trilha do sistema (`actorKind: system`), gravada na transação de cada mudança. */
  audit: ExportAuditContext;
}

/** Acesso ATUAL de quem pediu: o vínculo ativo lido no banco (papel e unidades) e o perfil pelo `AccessService`. */
export function postgresRequesterAccess<Tx>(backend: ReportExportBackend<Tx>, access: Pick<AccessService, 'effectiveFor'>): RequesterAccessResolver {
  return async (scope, userId) => {
    // Leitura curta e própria; o perfil é lido depois (nunca dentro de outra transação aberta).
    const membership = await backend.transaction(scope, (tx) => backend.repository.requesterMembership(tx, scope, userId));
    if (!membership) return null;
    const effective = await access.effectiveFor(scope.tenantId, scope.companyId, userId, { activeTenantRole: membership.tenantRole, companyRole: membership.companyRole });
    return { access: effective, businessUnitIds: membership.businessUnitIds };
  };
}

export function createPendingExportsJob(build: (ctx: FinanceJobContext) => ReportExportJobRuntime | null): ReportsJob {
  return {
    name: REPORTS_PENDING_EXPORTS_JOB,
    everyMs: REPORTS_PENDING_EXPORTS_EVERY_MS,
    async run(ctx) {
      const runtime = build(ctx);
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runtime.service.generatePending({
        scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, timeZone: ctx.timeZone }, now: ctx.now, audit: runtime.audit,
        requesterAccess: runtime.requesterAccess, checkpoint: ctx.checkpoint,
      });
      if (report.processed > 0 || report.failed > 0) {
        ctx.logger.info({ job: REPORTS_PENDING_EXPORTS_JOB, companyId: ctx.scope.companyId, processed: report.processed, failed: report.failed,
          retried: report.retried, codes: [...new Set(report.codes)] }, 'exportações em segundo plano');
      }
      if (report.retried > 0) {
        throw new FinanceJobDegradedError('REPORT_EXPORT_PARTIAL',
          `${report.retried} exportação(ões) não puderam ser geradas agora (${[...new Set(report.codes)].join(', ')}); elas voltam a ser tentadas em 15 minutos.`);
      }
      return { processed: report.processed, failed: report.failed };
    },
  };
}

export function createExportCleanupJob(build: (ctx: FinanceJobContext) => ReportExportJobRuntime | null): ReportsJob {
  return {
    name: REPORTS_EXPORT_CLEANUP_JOB,
    everyMs: REPORTS_EXPORT_CLEANUP_EVERY_MS,
    notBeforeHour: 3,
    notBeforeMinuteOfDay: EXPORT_CLEANUP_NOT_BEFORE_MINUTE,
    oncePerBusinessDay: true,
    async run(ctx) {
      const runtime = build(ctx);
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runtime.service.purgeExpired({
        scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, timeZone: ctx.timeZone }, now: ctx.now, audit: runtime.audit, checkpoint: ctx.checkpoint,
      });
      if (report.expired > 0 || report.failed > 0) {
        ctx.logger.info({ job: REPORTS_EXPORT_CLEANUP_JOB, companyId: ctx.scope.companyId, expired: report.expired, failed: report.failed,
          codes: [...new Set(report.codes)] }, 'limpeza das exportações vencidas');
      }
      if (report.failed > 0) {
        throw new FinanceJobDegradedError('REPORT_EXPORT_CLEANUP_PARTIAL',
          `Exportações vencidas ficaram sem apagar nesta rodada (${[...new Set(report.codes)].join(', ')}); a próxima rodada tenta de novo.`);
      }
      return { processed: report.expired, failed: 0 };
    },
  };
}

/** Postgres (papel dz23_app, RLS da empresa) + o armazenamento do DZ23 (S3/MinIO) + trilha como sistema. */
export function defaultReportExportJobRuntime(ctx: FinanceJobContext): ReportExportJobRuntime {
  const config = ConfigService.fromEnv();
  const storage = new StorageService(config);
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const backend: ReportExportBackend<unknown> = postgresReportExportBackend(ctx.database);
  const service = new ReportExportService<unknown>({
    backend,
    storage: {
      putObject: (input) => storage.putObject(input),
      deleteObject: (key) => storage.deleteObject(key),
      createSignedDownloadUrl: (input) => storage.createSignedDownloadUrl(input),
    },
    executor: postgresReportReadExecutor(ctx.database),
    reports: REPORTS_LIBRARY,
    clock: () => ctx.now,
    companyName: postgresExportCompanyName,
    // F6-D2 J13 (JUNCAO-W4): pedido de relatório personalizado gerado pela definição da D1, com o acesso de quem pediu.
    definitions: definitionExportResolver({
      repository: postgresDefinitionsRepository(ctx.database),
      workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module],
    }),
  });
  return {
    service,
    requesterAccess: postgresRequesterAccess(backend, new AccessService(new DatabaseAccessRepository(ctx.database))),
    audit: { sink: trail, request: workerAuditRequest('worker:relatorios') },
  };
}

export const pendingExportsReportsJob: ReportsJob = createPendingExportsJob(defaultReportExportJobRuntime);
export const exportCleanupReportsJob: ReportsJob = createExportCleanupJob(defaultReportExportJobRuntime);
