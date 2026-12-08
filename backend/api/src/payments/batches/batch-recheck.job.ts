/**
 * F3-FIX3 (pendência da E8): rotina `lote-reconsulta-agendados` do worker do financeiro (`worker:financeiro`),
 * a cada 30 minutos.
 *
 * O envio do lote grava o id do parceiro assim que ele responde; se o aviso `payment.executed` chegar ANTES
 * dessa gravação, a porta de eventos não acha o item e o aviso é ignorado (fica registrado como processado e
 * não volta). Esta rotina reconsulta os itens 'agendado' cujo dia de pagamento já chegou, SÓ LEITURA no
 * parceiro (`getPayment`: GET /v3/bill/{id} ou /v3/transfers/{id}), e aplica o resultado pelo mesmo caminho do
 * aviso (`PaymentBatchesService.recheckScheduled` → `apply`): pago → baixa uma vez; falhou → item falhou.
 * Nada é pago aqui (regra 0.8): só se registra o que o parceiro já executou com as aprovações do lote.
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada); nenhum privilégio novo para
 * dz23_scheduler. Trilha `payment.batch.*` como `sistema:lote` na transação de cada mudança. Sem parceiro de
 * lote ligado (PAYMENT_BATCH_PROVIDER = none, o padrão): não faz nada.
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { batchRecheckFinanceJob } from '../payments/batches/batch-recheck.job.js';
 *   … acrescentar `batchRecheckFinanceJob` em FINANCE_JOBS.
 */
import { ConfigService } from '../../config/config.service.js';
import { transactionalFinanceAuditWriter } from '../../finance/pos-finance-ledger.service.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { integrationPaymentConnections } from '../payment-connections.js';
import { BATCH_SYSTEM_ACTOR, createBatchPartnerResolver, PaymentBatchesService } from './batches.service.js';
import { postgresPaymentBatchesBackend } from './index.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { PartnerEnv } from '../partner/index.js';
import type { RecheckReport } from './batches.service.js';

export const BATCH_RECHECK_JOB = 'lote-reconsulta-agendados';
export const BATCH_RECHECK_EVERY_MS = 30 * 60 * 1000;

/** O que a rotina usa do serviço de lotes (o teste injeta um falso). */
export interface BatchRecheckRuntime {
  recheckScheduled(scope: FinanceScope, options: { checkpoint?: () => Promise<void> }): Promise<RecheckReport>;
}

/** Monta o serviço com o ambiente do processo; `null` quando nenhum parceiro de lote está ligado. */
export function defaultBatchRecheckRuntime(ctx: FinanceJobContext): BatchRecheckRuntime | null {
  const config = ConfigService.fromEnv();
  const secret = config.get('PARTNER_WEBHOOK_SECRET');
  const env: PartnerEnv = {
    PAYMENT_BOLETO_PROVIDER: config.get('PAYMENT_BOLETO_PROVIDER'),
    PAYMENT_BATCH_PROVIDER: config.get('PAYMENT_BATCH_PROVIDER'),
    PARTNER_API_BASE_URL: config.get('PARTNER_API_BASE_URL'),
    PARTNER_SIMULATOR_URL: config.get('PARTNER_SIMULATOR_URL'),
    ...(secret ? { PARTNER_WEBHOOK_SECRET: secret } : {}),
  };
  if ((env.PAYMENT_BATCH_PROVIDER ?? 'none') === 'none') return null;
  const connections = integrationPaymentConnections(new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  }));
  const systemAudit = transactionalFinanceAuditWriter();
  return new PaymentBatchesService<DatabaseTransaction>({
    backend: postgresPaymentBatchesBackend(ctx.database),
    partner: createBatchPartnerResolver({ env, connections }),
    // Sem pessoa: ator sistema:lote, sempre na transação da mudança (sem transação → não grava, como no webhook).
    systemAudit: async (event, transaction) => {
      if (!transaction) return;
      await systemAudit(event, transaction, { actorId: event.actorId ?? BATCH_SYSTEM_ACTOR, access: 'system', via: 'lote' });
    },
    now: () => ctx.now,
  });
}

export function createBatchRecheckJob(build: (ctx: FinanceJobContext) => BatchRecheckRuntime | null): FinanceJob {
  return {
    name: BATCH_RECHECK_JOB,
    everyMs: BATCH_RECHECK_EVERY_MS,
    async run(ctx) {
      let runtime: BatchRecheckRuntime | null;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção): falha a rotina com o código.
        throw Object.assign(new Error('BATCH_RECHECK_CONFIG_INVALID'), {
          code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'BATCH_RECHECK_CONFIG_INVALID',
        });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runtime.recheckScheduled(ctx.scope, { checkpoint: ctx.checkpoint });
      if (report.checked > 0) {
        ctx.logger.info({ job: BATCH_RECHECK_JOB, checked: report.checked, paid: report.paid, failed: report.failed, codes: [...new Set(report.errors)] },
          'reconsulta de itens de lote agendados');
      }
      return { processed: report.paid + report.failed, failed: report.errors.length };
    },
  };
}

export const batchRecheckFinanceJob: FinanceJob = createBatchRecheckJob(defaultBatchRecheckRuntime);
