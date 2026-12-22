/**
 * F5-B3 (ADR-0007 §2.7): rotina `alertas-validade` do worker de operações (`worker:operacoes`), uma vez por dia de negócio
 * da empresa a partir das 06:00 LOCAIS (fuso da empresa, `companies.timezone`, o mesmo relógio de todas as rotinas do
 * worker; `ctx.today` injetado, sem `new Date()` solto).
 *
 * Por empresa:
 *   1. (fora, uma transação de leitura) a antecedência (`inventory_settings.expiry_alert_days`, padrão 30) e os lotes com
 *      saldo e validade até hoje + antecedência que ainda não têm alerta na faixa de hoje (ou numa mais urgente);
 *   2. (um lote por vez, cada um na sua transação) grava o alerta da faixa (antecedência, 7 ou 0 dias) com id idempotente
 *      `deterministicUuid('dz23:inventory-expiry-alert:v1', [inquilino, empresa, lote, faixa])` e `ON CONFLICT DO NOTHING`
 *      (`UNIQUE (lote, faixa)` no banco), mais a trilha `inventory.lot.expiry_alerted` na MESMA transação. Rodar de novo
 *      no mesmo dia (ou em duas instâncias) não duplica.
 * Erro de um lote não para os outros. Terminou com lote em erro ou com mais candidatos que o teto da rodada →
 * `FinanceJobDegradedError` (a saúde degrada e o worker mantém a marca de frequência: sem laço apertado). Erro antes da
 * rodada (banco fora) sobe como veio; o worker de operações converte a 3ª falha seguida da mesma empresa em degradada.
 *
 * O aviso não vai a canal nenhum novo: o sino lê `GET /api/inventory/v2/lots/expiry-alerts` (padrão F4: tabela de alertas
 * do domínio + rota de leitura). Nada de estoque muda: só alerta.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { PostgresLotRepository } from './lot.repository.js';
import { EXPIRY_ALERTS_SYSTEM_ACTOR, daysBetween, expiryAlertId, expiryThresholds, thresholdFor } from './lot.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { LotRepository } from './lot.repository.js';
import type { InventoryScope } from './lot.types.js';

export const EXPIRY_ALERTS_JOB = 'alertas-validade';
export const EXPIRY_ALERTS_EVERY_MS = 24 * 60 * 60_000;
export const EXPIRY_ALERTS_NOT_BEFORE_HOUR = 6;
/** Teto de lotes por empresa e rodada (o resto fica para a próxima, com a saúde avisando). */
export const EXPIRY_ALERTS_MAX_LOTS = 2_000;

export interface ExpiryAlertsRuntime<Tx> {
  repository: LotRepository<Tx>;
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Trilha do sistema na transação do alerta. */
  audit(scope: InventoryScope, event: AuditEvent, tx: Tx): Promise<void>;
}

export type ExpiryAlertsReport = {
  alertDays: number;
  candidates: number;
  created: number;
  /** Já tinha (outra instância gravou antes): nada novo. */
  repeated: number;
  failed: number;
  truncated: boolean;
  codes: string[];
};

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'INVENTORY_EXPIRY_ALERT_FAILED';
}

/** Uma rodada numa empresa (função pura sobre o runtime; o teste usa a memória, a integração o Postgres). */
export async function runExpiryAlerts<Tx>(runtime: ExpiryAlertsRuntime<Tx>, scope: InventoryScope, today: string,
  options: { maxLots?: number; checkpoint?: () => Promise<void> } = {}): Promise<ExpiryAlertsReport> {
  const maxLots = options.maxLots ?? EXPIRY_ALERTS_MAX_LOTS;
  const prepared = await runtime.transaction(scope, async (tx) => {
    const alertDays = await runtime.repository.expiryAlertDays(tx, scope);
    return { alertDays, candidates: await runtime.repository.expiringLots(tx, scope, { today, alertDays, limit: maxLots + 1 }) };
  });
  const thresholds = expiryThresholds(prepared.alertDays);
  const truncated = prepared.candidates.length > maxLots;
  const report: ExpiryAlertsReport = { alertDays: prepared.alertDays, candidates: Math.min(prepared.candidates.length, maxLots), created: 0, repeated: 0, failed: 0, truncated, codes: [] };
  let index = 0;
  for (const lot of prepared.candidates.slice(0, maxLots)) {
    index += 1;
    if (options.checkpoint && index % 50 === 0) await options.checkpoint();
    const daysLeft = daysBetween(today, lot.expiresOn);
    const threshold = thresholdFor(daysLeft, thresholds);
    // A faixa de hoje já tem alerta (ou uma mais urgente): nada a fazer (o banco já filtra; a conta é a mesma).
    if (threshold === null || (lot.alertedMinThreshold !== null && lot.alertedMinThreshold <= threshold)) continue;
    try {
      const created = await runtime.transaction(scope, async (tx) => {
        const alert = {
          id: expiryAlertId(scope, lot.lotId, threshold), lotId: lot.lotId, productId: lot.productId, thresholdDays: threshold, expiresOn: lot.expiresOn,
          onHandMilli: lot.onHandMilli, businessDate: today,
        };
        const inserted = await runtime.repository.insertExpiryAlert(tx, scope, EXPIRY_ALERTS_SYSTEM_ACTOR, alert);
        if (inserted) {
          // FIX-O15A (R4-B-04): a quantidade NÃO vai no texto livre do resumo (a contagem cega a esconde na leitura de quem não
          // aprova inventário); fica só no campo estruturado `after.onHandMilli`, que a leitura da trilha sabe cortar.
          await runtime.audit(scope, {
            action: 'inventory.lot.expiry_alerted', resource: 'inventory_lot_expiry_alerts', recordId: alert.id,
            summary: daysLeft < 0 ? `Alerta de validade: lote ${lot.code} venceu há ${-daysLeft} dia(s).`
              : `Alerta de validade: lote ${lot.code} vence em ${daysLeft} dia(s) (faixa de ${threshold}).`,
            after: { lotId: lot.lotId, productId: lot.productId, thresholdDays: threshold, expiresOn: lot.expiresOn, onHandMilli: lot.onHandMilli, businessDate: today },
          }, tx);
        }
        return inserted;
      });
      if (created) report.created += 1;
      else report.repeated += 1;
    } catch (error) {
      report.failed += 1;
      report.codes.push(errorCodeOf(error));
    }
  }
  return report;
}

/** A rotina do worker. `build` devolve o runtime da rodada (`null` = nada a fazer). */
export function createExpiryAlertsJob<Tx>(build: (ctx: FinanceJobContext) => ExpiryAlertsRuntime<Tx> | null, options: { maxLots?: number } = {}): FinanceJob {
  return {
    name: EXPIRY_ALERTS_JOB,
    everyMs: EXPIRY_ALERTS_EVERY_MS,
    notBeforeHour: EXPIRY_ALERTS_NOT_BEFORE_HOUR,
    oncePerBusinessDay: true,
    async run(ctx) {
      const runtime = build(ctx);
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runExpiryAlerts(runtime, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, ctx.today,
        { ...(options.maxLots === undefined ? {} : { maxLots: options.maxLots }), checkpoint: ctx.checkpoint });
      if (report.created > 0 || report.failed > 0 || report.truncated) {
        ctx.logger.info({ job: EXPIRY_ALERTS_JOB, companyId: ctx.scope.companyId, created: report.created, repeated: report.repeated, failed: report.failed,
          truncated: report.truncated, codes: [...new Set(report.codes)] }, 'alertas de validade de lotes');
      }
      if (report.failed > 0 || report.truncated) {
        throw new FinanceJobDegradedError('INVENTORY_EXPIRY_ALERTS_PARTIAL', report.truncated
          ? `Mais de ${options.maxLots ?? EXPIRY_ALERTS_MAX_LOTS} lotes perto do vencimento nesta empresa: os demais entram na próxima rodada.`
          : `${report.failed} lote(s) ficaram sem alerta de validade nesta rodada; a próxima tenta de novo.`);
      }
      return { processed: report.created, failed: 0 };
    },
  };
}

/** Postgres (papel dz23_app, RLS da empresa da rodada) e trilha como sistema (`sistema:alertas-validade`). */
export function defaultExpiryAlertsRuntime(ctx: FinanceJobContext): ExpiryAlertsRuntime<DatabaseTransaction> {
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = workerAuditRequest(`worker:${EXPIRY_ALERTS_JOB}`);
  return {
    repository: new PostgresLotRepository(),
    transaction: (scope, work) => ctx.database.withTenantScope(scope, work),
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest,
      { ...event, scope, actorKind: 'system', actorId: EXPIRY_ALERTS_SYSTEM_ACTOR }, tx),
  };
}

export const expiryAlertsOperationsJob: FinanceJob = createExpiryAlertsJob(defaultExpiryAlertsRuntime);
