/**
 * F5-B3: rotinas do worker de operações (`worker:operacoes`). ARQUIVO DE JUNÇÃO a partir daqui: cada tarefa da F5 que cria
 * uma rotina entrega ao coordenador UMA linha (import + item na lista), por exemplo:
 *
 *   import { expiredReservationsOperationsJob } from '../inventory/reservations/reservations-expiry.job.js';
 *   export const OPERATIONS_JOBS: readonly OperationsJob[] = [..., expiredReservationsOperationsJob];
 *
 * Nome em kebab-case e único (e diferente das rotinas do financeiro e do fiscal); `everyMs` entre 1 min e 31 dias.
 * Nenhuma rotina aprova, fatura ou ajusta estoque por conta própria (regra 6): rotina de operações só confere, consulta,
 * avisa e limpa sobra sem dono.
 *
 *   alertas-validade      (B3)  uma vez por dia de negócio a partir das 06:00: alerta do sino por lote e faixa de validade
 *   conferencia-estoque   (B2)  a cada hora: confere os três saldos com o razão (não corrige; divergência degrada a saúde)
 *   reconsulta-tef        (D4)  a cada minuto: consulta na maquininha as cobranças pendentes ou incertas (só leitura)
 *   limpeza-fotos-os      (B3)  uma vez por dia de negócio a partir das 03:00: apaga arquivo de foto da OS sem anexo há 24 h
 *   reservas-expiradas    (B4)  a cada 5 min: expira as reservas vencidas (até 500 por empresa e rodada; libera o reservado)
 *   limpeza-oauth         (F7-B3) uma vez por dia de negócio a partir das 03:00: apaga código vencido há 1 dia e token vencido ou revogado há 90
 *   limpeza-pedidos-ia    (F7-FIX-K4) uma vez por dia de negócio a partir das 03:00: apaga o conteúdo do pedido de IA terminado há 90 dias
 *   acerto-limite-ia      (F7-LOTE-IA) a cada 5 min: acerta a reserva do limite de IA que ficou sem resultado (na dúvida, continua gasta)
 *   expurgo-midia-os      (FIX-PEND-88) uma vez por dia de negócio a partir das 04:00: apaga traço e fotos da OS 5 anos depois do fechamento
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../audit-trail/index.js';
import { ConfigService } from '../config/config.service.js';
import { usageLeftoversJob } from '../connection-permissions/usage-leftovers.job.js';
import { agentRequestsCleanupJob } from '../function-catalog/operations-cleanup.job.js';
import { PostgresInventoryReconciliationSource, createInventoryReconciliationJob } from '../inventory/ledger/index.js';
import { expiryAlertsOperationsJob } from '../inventory/lots/expiry-alerts.job.js';
import { createExpiredReservationsJob, postgresReservationExpiryRuntime } from '../inventory/reservations/index.js';
import { oauthCleanupOperationsJob } from '../oauth-server/oauth-cleanup.job.js';
import { tefRecheckOperationsJob } from '../pos/tef/tef-recheck.job.js';
import { mediaRetentionOperationsJob } from '../service-orders/attachments/media-retention.job.js';
import { orphanPhotosOperationsJob } from '../service-orders/attachments/orphan-photos.job.js';
import { createOperationsWorkerHealthEntry, workerAuditRequest } from './operations-worker.runtime.js';

import type { InventoryReconciliationRuntime } from '../inventory/ledger/index.js';
import type { FinanceJobContext } from './finance-worker.runtime.js';
import type { OperationsJob } from './operations-worker.runtime.js';

export const INVENTORY_RECONCILIATION_SYSTEM_ACTOR = 'sistema:conferencia-estoque';

/** `conferencia-estoque` (B2) no Postgres: retrato REPEATABLE READ por empresa e trilha como sistema (transação própria). */
export async function defaultInventoryReconciliationRuntime(ctx: FinanceJobContext): Promise<InventoryReconciliationRuntime> {
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = workerAuditRequest('worker:conferencia-estoque');
  return {
    source: new PostgresInventoryReconciliationSource(ctx.database),
    audit: (scope, event) => recordAuditMaybeInForeignTransaction(trail, systemRequest,
      { ...event, scope, actorKind: 'system', actorId: INVENTORY_RECONCILIATION_SYSTEM_ACTOR }),
  };
}

export const inventoryReconciliationOperationsJob: OperationsJob = createInventoryReconciliationJob(defaultInventoryReconciliationRuntime);

/** `reservas-expiradas` (B4): uma empresa por rodada; `ctx.now` é o relógio injetado do worker. */
export const expiredReservationsOperationsJob: OperationsJob = createExpiredReservationsJob((ctx) => postgresReservationExpiryRuntime(ctx.database, () => ctx.now));

export const OPERATIONS_JOBS: readonly OperationsJob[] = [
  expiryAlertsOperationsJob, inventoryReconciliationOperationsJob, tefRecheckOperationsJob, orphanPhotosOperationsJob, expiredReservationsOperationsJob, mediaRetentionOperationsJob, oauthCleanupOperationsJob, agentRequestsCleanupJob, usageLeftoversJob,
];

/** Cartão de saúde "Rotinas automáticas de estoque, caixa e ordem de serviço" (junção em `integrations/health/index.ts`). */
export const operationsWorkerHealthEntry = createOperationsWorkerHealthEntry(() => OPERATIONS_JOBS.map((job) => job.name));
