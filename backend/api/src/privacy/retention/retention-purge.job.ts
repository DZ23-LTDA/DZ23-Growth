/**
 * F3-EXPURGO: rotina `lgpd-expurgo-guarda` do worker do financeiro — elimina ao FIM DA GUARDA, conforme a coluna
 * "Depois do prazo" da matriz (docs/security/matriz-de-guarda.md), pela função SECURITY DEFINER
 * `dz23_private.privacy_purge_expired(inquilino, empresa, modo, lote)` (migração 20261203001800):
 *   - registro de guarda (`privacy_retention_records`) vencido e SEM trava → eliminado (o nome e o documento guardados
 *     somem; o título, o razão e o extrato continuam, já mascarados na anonimização);
 *   - arquivo original do extrato (classe 3) → eliminado: o DZ23 nunca guardou o conteúdo do OFX/CSV, só o nome e o
 *     SHA-256; o nome (pode identificar alguém) vira um rótulo e o hash fica;
 *   - aviso do provedor (classe 4, 180 dias técnico): o corpo bruto NUNCA é gravado (só `payload_sha256`): só contado;
 *   - registro excluído no dia a dia (classe 21, 90 dias a validar) → eliminado, em lotes, pela função própria (deleted-records.ts);
 *   - texto antigo de conversa da equipe com a Sofia, retirado das listas (mesma classe e prazo) → eliminado do mesmo jeito;
 *   - arquivo recebido pela Sofia (prazo na linha dele, a validar) → só conta;
 *   - razão (classe 2) e trilha de auditoria: NUNCA apagados — o razão vencido é só contado (eliminação por período
 *     inteiro e por empresa fica para a decisão da dona + contador).
 * Trava (guarda estendida): título em aberto, cobrança viva, parcelamento em aberto, pagamento sem título pendente,
 * contrato/mandato vivo ou processo registrado em `privacy_legal_holds` → o prazo não corre.
 *
 * MODO SIMULAR POR PADRÃO (decisão F3-GUARDA-D1): até a dona ratificar a matriz (PEND-07), a rotina só CONTA o que
 * eliminaria (a contagem fica em `privacy_purge_runs`). O modo real só liga com `PRIVACY_PURGE_MODE=real` no ambiente
 * do worker (junção: a variável entra no esquema de configuração; enquanto não entrar, é sempre simular).
 *
 * Por empresa, em lotes pequenos (100 por lote, até 20 lotes por rodada), idempotente (o que já saiu não volta a contar),
 * com trilha: `privacy_purge_events` (o que saiu, sem o dado eliminado) e um evento `privacy.retention.purge` na
 * audit_trail por lote que eliminou (só contagens). Dados pelo papel dz23_app (RLS da empresa da rodada).
 *
 * Junção (`scheduler/finance-jobs.ts`): `import { PRIVACY_JOBS } from './privacy-jobs.js';` e `...PRIVACY_JOBS` em FINANCE_JOBS.
 */
import { sql } from 'drizzle-orm';

import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { countExpiredSofiaMedia } from '../subject-requests/sofia-media.js';
import { purgeDeletedRecords, purgeTeamChatTexts } from './deleted-records.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ExpiredSofiaMedia } from '../subject-requests/sofia-media.js';
import type { DeletedRecordCounts, DeletedRecordsBatch } from './deleted-records.js';

export const PRIVACY_PURGE_JOB = 'lgpd-expurgo-guarda';
export const PRIVACY_PURGE_EVERY_MS = 24 * 60 * 60 * 1000;
/** Por lote (o banco aceita de 1 a 500). */
export const PRIVACY_PURGE_BATCH = 100;
/** Teto de lotes por empresa e rodada (o resto fica para a próxima). */
export const PRIVACY_PURGE_MAX_BATCHES = 20;
export const PRIVACY_PURGE_ACTOR = 'sistema:lgpd-expurgo';

export type PrivacyPurgeMode = 'simular' | 'real';
/** Decisão F3-GUARDA-D1: simular até a dona ratificar a matriz de guarda (PEND-07). */
export const PRIVACY_PURGE_DEFAULT_MODE: PrivacyPurgeMode = 'simular';

/**
 * Só o texto exato `real` liga a eliminação, e só com a SEGUNDA chave explícita de ratificação da matriz de guarda
 * (`PRIVACY_RETENTION_MATRIX_RATIFIED=true`, F3-FIX9 item 14; PEND-07). Qualquer outra coisa (ausente, vazio, maiúsculas,
 * `real` sem a ratificação) falha fechado para simular.
 */
export function privacyPurgeModeFrom(value: unknown, ratified: unknown = false): PrivacyPurgeMode {
  return value === 'real' && (ratified === true || ratified === 'true') ? 'real' : PRIVACY_PURGE_DEFAULT_MODE;
}

/** O que a configuração validada traz para o expurgo (F3-FIX9: as duas chaves entram no esquema de `env.ts`, junção). */
export type PrivacyPurgeConfig = { PRIVACY_PURGE_MODE?: unknown; PRIVACY_RETENTION_MATRIX_RATIFIED?: unknown };

/** Modo pedido × modo efetivo: `real` pedido sem a ratificação vira simular e avisa (`realRefused`). */
export function privacyPurgeModeOf(env: PrivacyPurgeConfig): { mode: PrivacyPurgeMode; realRefused: boolean } {
  const mode = privacyPurgeModeFrom(env.PRIVACY_PURGE_MODE, env.PRIVACY_RETENTION_MATRIX_RATIFIED);
  return { mode, realRefused: env.PRIVACY_PURGE_MODE === 'real' && mode !== 'real' };
}

export type PrivacyPurgeScope = { tenantId: string; companyId: string };

/** O que a função do banco devolve (o mesmo JSON gravado em privacy_purge_runs.counts). */
export interface PrivacyPurgeCounts {
  runId: string;
  mode: PrivacyPurgeMode;
  businessDate: string;
  policyVersion: number;
  /** expired = vencidos sem trava (simular: o que eliminaria); held = com trava; postponed = o fato andou (prazo novo). */
  retentionRecords: { expired: number; held: number; postponed: number; eliminated: number };
  statementFiles: { expired: number; held: number; postponed: number; eliminated: number };
  providerNotices: { pastPolicy: number; bodyStored: boolean; eliminated: number };
  /** Lançamentos do razão além do mínimo da classe 2: NUNCA apagados (decisão da dona + contador). */
  ledgerPendingDecision: number;
  /** Modo real: vencidos que ficaram para o próximo lote. */
  remaining: number;
}

export interface PrivacyPurgeRuntime<Tx = unknown> {
  transaction<T>(scope: PrivacyPurgeScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  purgeBatch(tx: Tx, scope: PrivacyPurgeScope, mode: PrivacyPurgeMode, limit: number): Promise<PrivacyPurgeCounts>;
  /** Um lote dos excluídos no dia a dia que passaram do prazo: simular só conta. */
  purgeDeletedRecords(tx: Tx, scope: PrivacyPurgeScope, mode: PrivacyPurgeMode, limit: number): Promise<DeletedRecordsBatch>;
  /** Um lote do texto antigo de conversa da equipe com a Sofia, com as mesmas regras. */
  purgeTeamChatTexts?(tx: Tx, scope: PrivacyPurgeScope, mode: PrivacyPurgeMode, limit: number): Promise<DeletedRecordsBatch>;
  /** Arquivos recebidos pela Sofia que passaram do prazo. Só conta, em qualquer modo. */
  countExpiredSofiaMedia?(tx: Tx, scope: PrivacyPurgeScope): Promise<ExpiredSofiaMedia>;
  /** Trilha como sistema, na transação do lote (falha desfaz o lote). */
  audit(scope: PrivacyPurgeScope, event: Omit<AuditEvent, 'scope'>, tx: Tx): Promise<void>;
}

export interface PrivacyPurgeReport {
  mode: PrivacyPurgeMode;
  batches: number;
  eliminated: number;
  /** Simular: o que eliminaria (registros + arquivos vencidos sem trava). */
  wouldEliminate: number;
  held: number;
  remaining: number;
  ledgerPendingDecision: number;
  /** Registros excluídos no dia a dia que passaram do prazo; `eliminated` só no modo real. */
  deletedRecords: DeletedRecordCounts;
  /** Texto antigo de conversa da equipe com a Sofia que passou do prazo. */
  teamChatTexts: DeletedRecordCounts;
  sofiaMedia: ExpiredSofiaMedia;
}

function eliminatedOf(counts: PrivacyPurgeCounts): number {
  return counts.retentionRecords.eliminated + counts.statementFiles.eliminated;
}

function purgeSummary(counts: PrivacyPurgeCounts): string {
  return `Expurgo ao fim da guarda (modo real): ${counts.retentionRecords.eliminated} registro(s) de guarda e `
    + `${counts.statementFiles.eliminated} arquivo(s) de extrato eliminados; ${counts.retentionRecords.held + counts.statementFiles.held} com trava; `
    + 'razão e trilha de auditoria não são apagados.';
}

/** Uma rodada para uma empresa: simular = uma contagem; real = lotes até acabar ou até o teto. */
export async function runPrivacyPurge<Tx>(runtime: PrivacyPurgeRuntime<Tx>, scope: PrivacyPurgeScope, mode: PrivacyPurgeMode,
  checkpoint: () => Promise<void>, options: { limit?: number; maxBatches?: number } = {}): Promise<PrivacyPurgeReport> {
  const limit = options.limit ?? PRIVACY_PURGE_BATCH;
  const maxBatches = mode === 'simular' ? 1 : options.maxBatches ?? PRIVACY_PURGE_MAX_BATCHES;
  const report: PrivacyPurgeReport = { mode, batches: 0, eliminated: 0, wouldEliminate: 0, held: 0, remaining: 0, ledgerPendingDecision: 0,
    deletedRecords: { expired: 0, held: 0, eliminated: 0 }, teamChatTexts: { expired: 0, held: 0, eliminated: 0 }, sofiaMedia: { expired: 0, held: 0 } };
  while (report.batches < maxBatches) {
    await checkpoint();
    const counts = await runtime.transaction(scope, async (tx) => {
      const result = await runtime.purgeBatch(tx, scope, mode, limit);
      if (mode === 'real' && eliminatedOf(result) > 0) {
        await runtime.audit(scope, {
          action: 'privacy.retention.purge',
          resource: 'privacy_requests',
          recordId: result.runId,
          summary: purgeSummary(result),
          after: { ...result },
          actorKind: 'system',
          actorId: PRIVACY_PURGE_ACTOR,
        }, tx);
      }
      return result;
    });
    report.batches += 1;
    report.eliminated += eliminatedOf(counts);
    report.wouldEliminate = counts.retentionRecords.expired + counts.statementFiles.expired;
    report.held = counts.retentionRecords.held + counts.statementFiles.held;
    report.remaining = counts.remaining;
    report.ledgerPendingDecision = counts.ledgerPendingDecision;
    if (mode === 'simular' || counts.remaining <= 0 || eliminatedOf(counts) === 0) break;
  }
  report.deletedRecords = await purgeDeleted(runtime, scope, checkpoint, maxBatches, 'registro(s) excluído(s)', (tx) => runtime.purgeDeletedRecords(tx, scope, mode, limit));
  if (runtime.purgeTeamChatTexts) {
    report.teamChatTexts = await purgeDeleted(runtime, scope, checkpoint, maxBatches, 'texto(s) antigo(s) de conversa da equipe', (tx) => runtime.purgeTeamChatTexts!(tx, scope, mode, limit));
  }
  if (runtime.countExpiredSofiaMedia) report.sofiaMedia = await runtime.transaction(scope, (tx) => runtime.countExpiredSofiaMedia!(tx, scope));
  return report;
}

/** O que a pessoa excluiu, em lotes próprios: cada um na sua transação, com a trilha (só contagens). */
async function purgeDeleted<Tx>(runtime: PrivacyPurgeRuntime<Tx>, scope: PrivacyPurgeScope, checkpoint: () => Promise<void>,
  maxBatches: number, what: string, purge: (tx: Tx) => Promise<DeletedRecordsBatch>): Promise<DeletedRecordCounts> {
  let counts: DeletedRecordCounts = { expired: 0, held: 0, eliminated: 0 };
  for (let batches = 0; batches < maxBatches; batches += 1) {
    await checkpoint();
    const batch = await runtime.transaction(scope, async (tx) => {
      const result = await purge(tx);
      if (result.eliminated > 0) {
        await runtime.audit(scope, {
          action: 'privacy.retention.purge',
          resource: 'privacy_requests',
          recordId: result.runId,
          summary: `Eliminação definitiva: ${result.eliminated} ${what} que passaram do prazo de guarda; ${result.remaining} para o próximo lote.`,
          after: { ...result },
          actorKind: 'system',
          actorId: PRIVACY_PURGE_ACTOR,
        }, tx);
      }
      return result;
    });
    counts = { expired: batch.expired - batch.eliminated, held: batch.held, eliminated: counts.eliminated + batch.eliminated };
    if (batch.eliminated === 0 || batch.remaining === 0) break;
  }
  return counts;
}

function countsOf(raw: unknown): PrivacyPurgeCounts {
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as PrivacyPurgeCounts;
}

/** A rotina no Postgres (papel dz23_app, RLS da empresa); `audit` grava a trilha na transação do lote. */
export function postgresPrivacyPurgeRuntime(database: DatabaseService,
  audit: (scope: PrivacyPurgeScope, event: Omit<AuditEvent, 'scope'>, tx: DatabaseTransaction) => Promise<void>): PrivacyPurgeRuntime<DatabaseTransaction> {
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    purgeBatch: async (tx, scope, mode, limit) => {
      const result = await tx.execute(sql`SELECT dz23_private.privacy_purge_expired(${scope.tenantId}, ${scope.companyId}, ${mode}, ${limit}) AS counts`);
      return countsOf((result.rows[0] as { counts: unknown }).counts);
    },
    purgeDeletedRecords,
    purgeTeamChatTexts,
    countExpiredSofiaMedia,
    audit,
  };
}

/** Monta a rotina com o ambiente do processo (modo pela configuração; sem a variável na configuração, simular). */
export function defaultPrivacyPurgeRuntime(ctx: FinanceJobContext): { runtime: PrivacyPurgeRuntime<DatabaseTransaction>; mode: PrivacyPurgeMode;
  realRefused?: boolean } {
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${PRIVACY_PURGE_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const runtime = postgresPrivacyPurgeRuntime(ctx.database,
    (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope }, tx));
  // F3-FIX9 (14): o modo vem da configuração validada (env.ts: PRIVACY_PURGE_MODE e PRIVACY_RETENTION_MATRIX_RATIFIED,
  // junção FIX9 §2); enquanto a junção não entra, as duas chaves ainda chegam sem esquema e o padrão continua simular.
  return { runtime, ...privacyPurgeModeOf(config.env as PrivacyPurgeConfig) };
}

export function createPrivacyPurgeJob<Tx>(build: (ctx: FinanceJobContext) => { runtime: PrivacyPurgeRuntime<Tx>; mode: PrivacyPurgeMode;
  realRefused?: boolean }): FinanceJob {
  return {
    name: PRIVACY_PURGE_JOB,
    everyMs: PRIVACY_PURGE_EVERY_MS,
    // F3-FIX9 (11): uma vez por DIA DE NEGÓCIO da empresa (fuso dela), como dda-sync e mandate-charges.
    oncePerBusinessDay: true,
    async run(ctx) {
      const { runtime, mode, realRefused } = build(ctx);
      if (realRefused) {
        ctx.logger.warn({ job: PRIVACY_PURGE_JOB, requested: 'real', mode },
          'expurgo: modo real pedido sem PRIVACY_RETENTION_MATRIX_RATIFIED=true (matriz de guarda não ratificada); rodando em simulação');
      }
      const report = await runPrivacyPurge(runtime, ctx.scope, mode, ctx.checkpoint);
      ctx.logger.info({
        job: PRIVACY_PURGE_JOB, mode: report.mode, batches: report.batches, eliminated: report.eliminated, wouldEliminate: report.wouldEliminate,
        held: report.held, remaining: report.remaining, ledgerPendingDecision: report.ledgerPendingDecision,
        deletedRecords: report.deletedRecords, teamChatTexts: report.teamChatTexts, sofiaMedia: report.sofiaMedia,
      }, mode === 'real' ? 'expurgo ao fim da guarda' : 'expurgo ao fim da guarda (simulação)');
      return { processed: report.eliminated + report.deletedRecords.eliminated + report.teamChatTexts.eliminated, failed: 0 };
    },
  };
}

export const privacyPurgeFinanceJob: FinanceJob = createPrivacyPurgeJob(defaultPrivacyPurgeRuntime);
