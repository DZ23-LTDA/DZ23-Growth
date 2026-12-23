import { randomUUID } from 'node:crypto';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { channelErrorCode, normalizeEmail } from '../../dunning/channels/channel.port.js';
import {
  DrizzleIntegrationAuditRecorder, DrizzleIntegrationConnectionRepository, EmailIntegrationConsumer, IntegrationConnectionService, IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { DATASET_WORKSPACE_MODULE } from '../../plugins/reports-builder.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { definitionExportResolver } from '../builder/definition-export.js';
import { reportsActionAllowed } from '../builder/definitions.service.js';
import { reportScopeOf } from '../engine/index.js';
import { defaultReportExportJobRuntime } from '../export/export-jobs.js';
import { REPORTS_LIBRARY } from '../library/index.js';
import { postgresDefinitionsRepository } from '../views/index.js';
import { dueOccurrences, nextOccurrences } from './occurrences.js';
import { REPORTS_DELIVERY_ACTOR, composeReportEmail, createReportEmailResolver, reportDeliveryIdempotencyKey } from './report-email.js';
import { readReportsEmailEnv } from './schedule-env.js';
import { workerModuleEnabled } from './module-enabled.js';
import { postgresReportScheduleBackend } from './schedule.repository.js';
import { canViewReports, recordScheduleAudit, resolveScheduleSource, scheduleAuditFields, scheduleAuthorizationHash } from './schedule.service.js';

import type { AuditSink } from '../../audit-trail/audit-trail.service.js';
import type { MessageChannel } from '../../dunning/channels/channel.port.js';
import type { FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ReportsJob } from '../../scheduler/reports-worker.runtime.js';
import type { AnyLibraryReport, ReportScope } from '../engine/index.js';
import type { ExportAuditContext, ReportExportService, ReportExportView, RequesterAccessResolver } from '../export/export.service.js';
import type { Occurrence } from './occurrences.js';
import type { ReportEmailResolver } from './report-email.js';
import type { CompanyScope, DeliveryStatus, ReportScheduleBackend, StoredDelivery, StoredSchedule } from './schedule.repository.js';
import type { ScheduleSourceDeps, SuspensionReason } from './schedule.service.js';

/**
 * F6-E1 (REQ-F6-020, REQ-F6-021, REQ-F6-022; R-F6-21; ADR-0009 §2.9): a rotina `envio-agendado-relatorios`, a cada 5 minutos.
 *
 * Para cada agendamento ativo com ocorrência vencida:
 *   1. a configuração gravada é a autorizada? O dono continua na empresa, cria relatórios e acessa a fonte? O módulo do relatório
 *      está ligado na empresa (senão o link não abriria para ninguém)? Senão → `suspenso`;
 *   2. só a ocorrência mais recente é enviada; as anteriores ficam `pulada: ocorrencia_perdida`;
 *   3. para cada destinatário da versão autorizada: acesso DELE conferido na hora (sem acesso → `pulada: sem_acesso`), provedor e
 *      contato, e a exportação gerada com o acesso dele pela D2 (chave de repetição por ocorrência: nova tentativa não gera outro
 *      arquivo; o período é o do dia da ocorrência). Depois de gerar, tudo é conferido DE NOVO: acesso à fonte, conta ativa, contato
 *      e se ela pode baixar aquele arquivo (perdeu uma unidade ou um centro de custo → `sem_acesso`);
 *   4. RESERVA a entrega numa transação própria, confirmada, depois de travar o agendamento e conferir que a versão autorizada
 *      ainda vale; só então chama o provedor, FORA de transação; o resultado vai para `report_deliveries` com o id da reserva.
 *
 * Reserva sem resultado há mais de 15 minutos (o processo caiu no meio) vira `incerta` e NUNCA é reenviada: é melhor um e-mail
 * faltar do que sair duas vezes. Falha antes da reserva (armazenamento fora, arquivo ainda sendo gerado) fica para a próxima
 * rodada, até a ocorrência seguinte vencer.
 *
 * Nenhuma rotina autoriza nada. O log e a trilha levam só ids, códigos e contagens (nunca e-mail, valor ou linha).
 */
export const SCHEDULED_DELIVERIES_JOB = 'envio-agendado-relatorios';
export const SCHEDULED_DELIVERIES_EVERY_MS = 5 * 60_000;
/** Bem acima do tempo de uma chamada ao provedor (segundos) e do lease do worker (10 min). */
export const RESERVATION_STALE_MS = 15 * 60_000;
const MAX_SCHEDULES_PER_ROUND = 50;
const MAX_ORPHANS_PER_ROUND = 200;

export interface DeliveryRoundReport {
  sent: number;
  skipped: number;
  failed: number;
  uncertain: number;
  /** Ficaram para a próxima rodada (nada reservado). */
  deferred: number;
  suspended: number;
  codes: string[];
}

export interface DeliveryRoundInput {
  scope: CompanyScope & { timeZone: string };
  now: Date;
  audit: ExportAuditContext;
  /** Renova o lease; lança se outra instância tomou (a rodada para). */
  checkpoint?: () => Promise<void>;
}

export interface ScheduledDeliveryRunnerDeps<Tx> extends ScheduleSourceDeps {
  backend: ReportScheduleBackend<Tx>;
  exports: ReportExportService<unknown>;
  requesterAccess: RequesterAccessResolver;
  email: ReportEmailResolver;
  publicBaseUrl: string;
  /** Módulo ligado na empresa e na licença (a mesma pergunta da API). Sem ela, a rotina não confere (testes). */
  moduleEnabled?: (scope: CompanyScope, moduleId: string) => Promise<boolean>;
  /** Relógio dos registros (a reserva é marcada com a hora real, não com o início da rodada). */
  clock: () => Date;
  ids?: () => string;
}

type Round = DeliveryRoundInput & { report: DeliveryRoundReport; company: CompanyScope };
type Outcome = 'done' | 'deferred' | 'schedule_changed';

/** Códigos da exportação que querem dizer "esta pessoa não pode ver este relatório". */
const NO_ACCESS_CODES: ReadonlySet<string> = new Set(['REPORT_EXPORT_SEM_ACESSO', 'REPORT_EXPORT_SOURCE_GONE', 'REPORT_NOT_FOUND', 'ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED']);
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,80}$/u;

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'REPORT_DELIVERY_FAILED';
}

/** 4xx com código = o pedido não tem conserto nesta ocorrência; o resto é passageiro. */
function isPermanent(error: unknown): boolean {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/** O lease perdido para a rodada inteira; não é falha de um agendamento. */
class RoundStopped extends Error {
  constructor(override readonly cause: unknown) {
    super('REPORT_DELIVERY_ROUND_STOPPED');
  }
}

/** A exportação feita pela rotina aparece na trilha como do sistema. */
function asSystem(audit: ExportAuditContext): ExportAuditContext {
  const inner = audit.sink;
  if (!inner) return audit;
  const system = { actorKind: 'system', actorId: REPORTS_DELIVERY_ACTOR } as const;
  const sink: AuditSink = {
    record: (request, event) => inner.record(request, { ...event, ...system }),
    ...(inner.recordInTransaction ? { recordInTransaction: (request, event, transaction) => inner.recordInTransaction!(request, { ...event, ...system }, transaction) } : {}),
  };
  return { ...audit, sink };
}

export class ScheduledDeliveryRunner<Tx> {
  private readonly ids: () => string;

  constructor(private readonly deps: ScheduledDeliveryRunnerDeps<Tx>) {
    this.ids = deps.ids ?? (() => randomUUID());
  }

  /** Uma rodada de UMA empresa. */
  async run(input: DeliveryRoundInput): Promise<DeliveryRoundReport> {
    const report: DeliveryRoundReport = { sent: 0, skipped: 0, failed: 0, uncertain: 0, deferred: 0, suspended: 0, codes: [] };
    const round: Round = { ...input, report, company: { tenantId: input.scope.tenantId, companyId: input.scope.companyId } };
    await this.settleOrphans(round);
    const due = await this.deps.backend.transaction(round.company, (tx) => this.deps.backend.repository.due(tx, round.company, round.now, MAX_SCHEDULES_PER_ROUND));
    for (const schedule of due) {
      try {
        await this.processSchedule(round, schedule);
      } catch (error) {
        if (error instanceof RoundStopped) throw error.cause;
        // Uma falha não para os outros agendamentos; este volta na próxima rodada (o que foi reservado não é reenviado).
        report.deferred += 1;
        report.codes.push(codeOf(error));
      }
    }
    return report;
  }

  /* ---------------------------------- reservas órfãs ---------------------------------- */

  private async settleOrphans(round: Round): Promise<void> {
    const { repository } = this.deps.backend;
    const before = new Date(round.now.getTime() - RESERVATION_STALE_MS);
    const orphans = await this.deps.backend.transaction(round.company, (tx) => repository.orphans(tx, round.company, before, MAX_ORPHANS_PER_ROUND));
    for (const orphan of orphans) {
      const saved = await this.saveDelivery(round, {
        id: orphan.id, scheduleId: orphan.scheduleId, scheduleVersion: orphan.scheduleVersion, occurrenceKey: orphan.occurrenceKey, recipientUserId: orphan.recipientUserId,
        exportId: orphan.exportId, status: 'incerta', reason: 'reserva_sem_resultado', provider: null, providerMessageId: null, bodySha256: null,
      });
      if (saved) round.report.uncertain += 1;
    }
  }

  /* ------------------------------------ agendamento ------------------------------------ */

  private async processSchedule(round: Round, schedule: StoredSchedule): Promise<void> {
    if (schedule.authorizationHash !== scheduleAuthorizationHash(schedule)) return this.suspend(round, schedule, 'autorizacao_invalida');
    const owner = await this.scopeOf(round, schedule.ownerId, round.now);
    if (!owner) return this.suspend(round, schedule, 'dono_fora_da_empresa');
    if (!reportsActionAllowed(owner, 'create')) return this.suspend(round, schedule, 'dono_sem_permissao');
    const report = await this.usableReport(owner, schedule);
    if (!report) return this.suspend(round, schedule, 'fonte_indisponivel');
    if (this.deps.moduleEnabled && !(await this.deps.moduleEnabled(round.company, report.module))) return this.suspend(round, schedule, 'modulo_desligado');

    const { send, missed } = dueOccurrences(schedule, new Date(Date.parse(schedule.nextOccurrenceAt ?? round.now.toISOString()) - 1), round.now);
    if (missed.length > 0 && !(await this.skipMissed(round, schedule, missed))) return;
    if (send) {
      const handled = await this.deps.backend.transaction(round.company, (tx) => this.deps.backend.repository.handled(tx, round.company, schedule.id, send.key));
      let deferred = false;
      for (const recipient of schedule.recipients) {
        if (handled.has(recipient)) continue;
        await this.checkpoint(round);
        const outcome = await this.deliver(round, schedule, send, recipient);
        if (outcome === 'schedule_changed') return;
        if (outcome === 'deferred') deferred = true;
      }
      if (deferred) return;
    }
    await this.advance(round, schedule);
  }

  private async checkpoint(round: Round): Promise<void> {
    try {
      await round.checkpoint?.();
    } catch (error) {
      throw new RoundStopped(error);
    }
  }

  /** Trava o agendamento e só segue se ele continua ativo, na mesma versão e com a mesma autorização. */
  private async whileAuthorized<T>(round: Round, schedule: StoredSchedule, work: (tx: Tx, current: StoredSchedule) => Promise<T>): Promise<T | 'schedule_changed'> {
    return this.deps.backend.transaction(round.company, async (tx) => {
      const current = await this.deps.backend.repository.lock(tx, round.company, schedule.id);
      if (!current || current.status !== 'ativo' || current.version !== schedule.version || current.authorizationHash !== schedule.authorizationHash) return 'schedule_changed';
      return work(tx, current);
    });
  }

  private async suspend(round: Round, schedule: StoredSchedule, reason: SuspensionReason): Promise<void> {
    const { backend } = this.deps;
    const done = await this.whileAuthorized(round, schedule, async (tx, current) => {
      const at = this.deps.clock().toISOString();
      const row: StoredSchedule = { ...current, status: 'suspenso', suspendedReason: reason, nextOccurrenceAt: null, updatedAt: at, updatedBy: REPORTS_DELIVERY_ACTOR };
      await backend.repository.save(tx, row, current.version);
      await backend.repository.addEvent(tx, round.company, {
        id: this.ids(), scheduleId: row.id, kind: 'suspenso', actorId: REPORTS_DELIVERY_ACTOR, scheduleVersion: row.version, previewHash: null, reason, createdAt: at,
      });
      await recordScheduleAudit(backend, round.audit, {
        action: 'reports.schedule.suspended', resource: 'report_schedules', recordId: row.id, scope: round.company, actorKind: 'system', actorId: REPORTS_DELIVERY_ACTOR,
        summary: `Envio agendado "${row.name}" suspenso pela rotina (${reason}).`, before: scheduleAuditFields(current), after: { ...scheduleAuditFields(row), suspendedReason: reason },
      }, tx);
      return true;
    });
    if (done === true) round.report.suspended += 1;
  }

  private async skipMissed(round: Round, schedule: StoredSchedule, missed: readonly Occurrence[]): Promise<boolean> {
    const skipped = await this.whileAuthorized(round, schedule, async (tx) => {
      let count = 0;
      for (const occurrence of missed) {
        for (const recipientUserId of schedule.recipients) {
          if (await this.insertDelivery(round, tx, { ...this.blank(schedule, occurrence, recipientUserId), status: 'pulada', reason: 'ocorrencia_perdida' })) count += 1;
        }
      }
      return count;
    });
    if (skipped === 'schedule_changed') return false;
    round.report.skipped += skipped;
    return true;
  }

  private async advance(round: Round, schedule: StoredSchedule): Promise<void> {
    await this.whileAuthorized(round, schedule, async (tx, current) => {
      const next = nextOccurrences(current, round.now, current.timeZone, 1)[0]!;
      await this.deps.backend.repository.save(tx, { ...current, nextOccurrenceAt: next.at.toISOString(), updatedAt: this.deps.clock().toISOString(), updatedBy: REPORTS_DELIVERY_ACTOR }, current.version);
    });
  }

  /* ------------------------------------ destinatário ------------------------------------ */

  private async deliver(round: Round, schedule: StoredSchedule, occurrence: Occurrence, recipient: string): Promise<Outcome> {
    const skip = async (reason: string, status: 'pulada' | 'falhou' = 'pulada'): Promise<Outcome> => {
      const saved = await this.whileAuthorized(round, schedule, (tx) => this.insertDelivery(round, tx, { ...this.blank(schedule, occurrence, recipient), status, reason }));
      if (saved === 'schedule_changed') return 'schedule_changed';
      if (saved) round.report[status === 'pulada' ? 'skipped' : 'failed'] += 1;
      return 'done';
    };

    // O "hoje" do relatório é o dia da ocorrência: uma nova tentativa depois não muda o período.
    const scope = await this.scopeOf(round, recipient, occurrence.at);
    if (!scope || !(await this.usableReport(scope, schedule))) return skip('sem_acesso');
    const channel = await this.deps.email.resolve(round.company);
    if (!channel) return skip('sem_provedor');
    const before = await this.contactOf(round, recipient);
    if ('skip' in before) return skip(before.skip);

    const generated = await this.generate(round, schedule, occurrence, scope);
    if (generated.kind === 'deferred') {
      round.report.deferred += 1;
      round.report.codes.push(generated.code);
      return 'deferred';
    }
    if (generated.kind === 'refused') return NO_ACCESS_CODES.has(generated.code) ? skip('sem_acesso') : skip(generated.code, 'falhou');

    // Gerar pode levar minutos (ou ter sido noutra rodada): acesso, arquivo, conta e contato são conferidos de novo na hora de mandar.
    const stillAllowed = await this.scopeOf(round, recipient, occurrence.at);
    if (!stillAllowed || !(await this.usableReport(stillAllowed, schedule)) || !(await this.deps.exports.canDownload({ scope: stillAllowed }, generated.exported.id))) return skip('sem_acesso');
    await this.checkpoint(round);
    const contact = await this.contactOf(round, recipient);
    if ('skip' in contact) return skip(contact.skip);
    return this.send(round, schedule, occurrence, { recipient, to: contact.to, channel, exported: generated.exported });
  }

  /** Reserva (confirmada) → provedor (fora de transação) → resultado. */
  private async send(round: Round, schedule: StoredSchedule, occurrence: Occurrence, target: { recipient: string; to: string; channel: MessageChannel; exported: ReportExportView }): Promise<Outcome> {
    const { channel, exported } = target;
    const email = composeReportEmail({
      name: schedule.name, exportId: exported.id, publicBaseUrl: this.deps.publicBaseUrl,
      period: { from: String(exported.filters?.from), to: String(exported.filters?.to) },
    });
    const id = this.ids();
    const reserved = await this.whileAuthorized(round, schedule, async (tx) => {
      const ok = await this.deps.backend.repository.reserve(tx, round.company, {
        id, scheduleId: schedule.id, scheduleVersion: schedule.version, occurrenceKey: occurrence.key, recipientUserId: target.recipient, exportId: exported.id,
        createdAt: this.deps.clock().toISOString(), createdBy: REPORTS_DELIVERY_ACTOR,
      });
      if (ok) {
        await recordScheduleAudit(this.deps.backend, round.audit, {
          action: 'reports.delivery.reserved', resource: 'report_deliveries', recordId: id, scope: round.company, actorKind: 'system', actorId: REPORTS_DELIVERY_ACTOR,
          summary: 'Entrega do envio agendado reservada antes de chamar o provedor de e-mail.',
          after: { scheduleId: schedule.id, scheduleVersion: schedule.version, occurrenceKey: occurrence.key, recipientUserId: target.recipient, exportId: exported.id },
        }, tx);
      }
      return ok;
    });
    if (reserved === 'schedule_changed') return 'schedule_changed';
    // Outra rodada já tratou: nada a fazer.
    if (!reserved) return 'done';

    let result: { status: DeliveryStatus; reason: string | null; providerMessageId: string | null };
    try {
      const sent = await channel.send(round.company, { to: target.to, subject: email.subject, body: email.body, idempotencyKey: reportDeliveryIdempotencyKey(id) });
      result = { status: 'enviada', reason: null, providerMessageId: sent.providerMessageId };
    } catch (error) {
      const { code, kind } = channelErrorCode(error);
      result = { status: kind === 'uncertain' ? 'incerta' : 'falhou', reason: code, providerMessageId: null };
    }
    try {
      const saved = await this.saveDelivery(round, {
        ...this.blank(schedule, occurrence, target.recipient), id, exportId: exported.id, provider: channel.provider, bodySha256: email.bodySha256, ...result,
      });
      if (saved) round.report[result.status === 'enviada' ? 'sent' : result.status === 'incerta' ? 'uncertain' : 'failed'] += 1;
    } catch (error) {
      // O e-mail pode ter saído e o resultado não foi gravado: a reserva fica e vira "incerta" depois do prazo.
      round.report.failed += 1;
      round.report.codes.push('REPORT_DELIVERY_RESULT_NOT_SAVED', codeOf(error));
    }
    return 'done';
  }

  /** O arquivo do destinatário, pela exportação em segundo plano da D2, com o acesso dele. */
  private async generate(round: Round, schedule: StoredSchedule, occurrence: Occurrence, scope: ReportScope): Promise<
    { kind: 'ready'; exported: ReportExportView } | { kind: 'refused'; code: string } | { kind: 'deferred'; code: string }
  > {
    const ctx = { scope, audit: asSystem(round.audit) };
    try {
      let { export: exported } = await this.deps.exports.requestExport(ctx, {
        source: schedule.source, query: schedule.filters, format: schedule.format, idempotencyKey: `envio-agendado:${schedule.id}:v${schedule.version}:${occurrence.key}`,
      });
      if (exported.status === 'pendente' || exported.status === 'gerando') {
        // Gera agora (um `gerando` parado há mais de 15 minutos volta a ser pego); o que outra rodada está gerando fica para a próxima.
        await this.deps.exports.generatePending({ scope: round.scope, now: round.now, audit: round.audit, requesterAccess: this.deps.requesterAccess, checkpoint: () => this.checkpoint(round) });
        ({ export: exported } = await this.deps.exports.get(ctx, exported.id));
      }
      if (exported.status === 'pronto') return { kind: 'ready', exported };
      if (exported.status === 'falhou') return { kind: 'refused', code: exported.errorCode ?? 'REPORT_EXPORT_FAILED' };
      if (exported.status === 'expirado') return { kind: 'refused', code: 'REPORT_EXPORT_EXPIRED' };
      return { kind: 'deferred', code: 'REPORT_EXPORT_NOT_READY' };
    } catch (error) {
      if (error instanceof RoundStopped) throw error;
      return { kind: isPermanent(error) ? 'refused' : 'deferred', code: codeOf(error) };
    }
  }

  /* -------------------------------------- acesso -------------------------------------- */

  /** O acesso ATUAL da pessoa, lido no banco; fora da empresa → `null`. */
  private async scopeOf(round: Round, userId: string, today: Date): Promise<ReportScope | null> {
    const found = await this.deps.requesterAccess(round.company, userId);
    return found ? reportScopeOf({
      ...round.company, actorId: userId, access: found.access, memberBusinessUnitIds: found.businessUnitIds, timeZone: round.scope.timeZone, now: today,
    }) : null;
  }

  /** O relatório da fonte, se a pessoa pode usá-lo agora; senão `null`. */
  private async usableReport(scope: ReportScope, schedule: StoredSchedule): Promise<AnyLibraryReport | null> {
    if (!canViewReports(scope)) return null;
    const found = await resolveScheduleSource(this.deps, scope, schedule.source);
    return found?.access.allowed ? found.report : null;
  }

  /** O e-mail de AGORA da pessoa, ou por que não mandar. */
  private async contactOf(round: Round, userId: string): Promise<{ to: string } | { skip: 'sem_acesso' | 'sem_contato' }> {
    const person = (await this.deps.backend.transaction(round.company, (tx) => this.deps.backend.repository.members(tx, round.company, [userId]))).get(userId);
    // Sem conta encontrada não há contato; conta encontrada e desativada perde o acesso.
    if (!person || (!person.userActive && person.email !== null)) return { skip: 'sem_acesso' };
    const to = normalizeEmail(person.email);
    return to ? { to } : { skip: 'sem_contato' };
  }

  /* -------------------------------------- gravação -------------------------------------- */

  private blank(schedule: StoredSchedule, occurrence: Occurrence, recipientUserId: string): Omit<StoredDelivery, 'status' | 'createdAt' | 'createdBy'> {
    return {
      id: this.ids(), scheduleId: schedule.id, scheduleVersion: schedule.version, occurrenceKey: occurrence.key, recipientUserId, reason: null, exportId: null, provider: null,
      providerMessageId: null, bodySha256: null,
    };
  }

  private saveDelivery(round: Round, row: Omit<StoredDelivery, 'createdAt' | 'createdBy'>): Promise<boolean> {
    return this.deps.backend.transaction(round.company, (tx) => this.insertDelivery(round, tx, row));
  }

  /** Grava o resultado e a trilha juntos; `false` = já havia resultado (ou reserva de outra rodada). */
  private async insertDelivery(round: Round, tx: Tx, row: Omit<StoredDelivery, 'createdAt' | 'createdBy'>): Promise<boolean> {
    const saved = await this.deps.backend.repository.insertDelivery(tx, round.company, { ...row, createdAt: this.deps.clock().toISOString(), createdBy: REPORTS_DELIVERY_ACTOR });
    if (!saved) return false;
    const names = { enviada: ['sent', 'enviada'], pulada: ['skipped', 'pulada'], falhou: ['failed', 'não enviada'], incerta: ['uncertain', 'incerta (não será reenviada)'] } as const;
    const [action, label] = names[row.status];
    await recordScheduleAudit(this.deps.backend, round.audit, {
      action: `reports.delivery.${action}`, resource: 'report_deliveries', recordId: row.id, scope: round.company, actorKind: 'system', actorId: REPORTS_DELIVERY_ACTOR,
      summary: `Entrega do envio agendado ${label}${row.reason ? `: ${row.reason}` : ''}.`,
      after: {
        scheduleId: row.scheduleId, scheduleVersion: row.scheduleVersion, occurrenceKey: row.occurrenceKey, recipientUserId: row.recipientUserId, status: row.status, reason: row.reason,
        exportId: row.exportId, provider: row.provider, providerMessageId: row.providerMessageId, bodySha256: row.bodySha256,
      },
    }, tx);
    return true;
  }
}

/* ------------------------------------------------------------------------------------------------
 * A rotina do worker:relatorios (junção em scheduler/reports-jobs.ts)
 * ---------------------------------------------------------------------------------------------- */

export interface ScheduledDeliveryRuntime {
  runner: Pick<ScheduledDeliveryRunner<unknown>, 'run'>;
  audit: ExportAuditContext;
}

export function createScheduledDeliveriesJob(build: (ctx: FinanceJobContext) => ScheduledDeliveryRuntime): ReportsJob {
  return {
    name: SCHEDULED_DELIVERIES_JOB,
    everyMs: SCHEDULED_DELIVERIES_EVERY_MS,
    async run(ctx) {
      // Ambiente perigoso (simulador em produção) falha aqui, com o código, antes de qualquer envio.
      const runtime = build(ctx);
      const report = await runtime.runner.run({
        scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, timeZone: ctx.timeZone }, now: ctx.now, audit: runtime.audit, checkpoint: ctx.checkpoint,
      });
      const codes = [...new Set(report.codes)];
      if (Object.values(report).some((value) => typeof value === 'number' && value > 0)) {
        ctx.logger.info({ job: SCHEDULED_DELIVERIES_JOB, companyId: ctx.scope.companyId, ...report, codes }, 'envios agendados de relatórios');
      }
      if (codes.length > 0) {
        throw new FinanceJobDegradedError('REPORT_DELIVERY_PARTIAL', `Parte dos envios agendados não terminou nesta rodada (${codes.join(', ')}); o que não foi reservado volta na próxima.`);
      }
      return { processed: report.sent + report.skipped, failed: report.failed + report.uncertain };
    },
  };
}

/** Postgres (papel dz23_app, RLS da empresa), a exportação da D2 e a conexão de e-mail da empresa. */
export function defaultScheduledDeliveryRuntime(ctx: FinanceJobContext): ScheduledDeliveryRuntime {
  const config = ConfigService.fromEnv();
  const env = readReportsEmailEnv(config.env);
  const connections = new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  });
  const exportsRuntime = defaultReportExportJobRuntime(ctx);
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const backend: ReportScheduleBackend<unknown> = postgresReportScheduleBackend(ctx.database);
  return {
    runner: new ScheduledDeliveryRunner<unknown>({
      backend,
      reports: REPORTS_LIBRARY,
      definitions: definitionExportResolver({ repository: postgresDefinitionsRepository(ctx.database), workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }),
      exports: exportsRuntime.service,
      requesterAccess: exportsRuntime.requesterAccess,
      email: createReportEmailResolver({ env, connections, emailConsumer: new EmailIntegrationConsumer({ connections }) }),
      publicBaseUrl: config.get('APP_PUBLIC_URL'),
      moduleEnabled: workerModuleEnabled(config, ctx.database),
      clock: () => new Date(),
    }),
    audit: { sink: trail, request: workerAuditRequest('worker:relatorios') },
  };
}

export const scheduledDeliveriesReportsJob: ReportsJob = createScheduledDeliveriesJob(defaultScheduledDeliveryRuntime);
