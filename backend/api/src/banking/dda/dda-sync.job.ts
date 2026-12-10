/**
 * F3-D6: rotina `dda-sync` do worker do financeiro (`worker:financeiro`), diária a partir das 7h (horário de
 * Brasília). Para cada empresa: pede ao parceiro os boletos do DDA dos últimos 35 dias, guarda os NOVOS (o
 * mesmo boleto não entra duas vezes — único no banco) e marca como pago o boleto cuja parcela ligada foi paga.
 * Nada é lançado nem pago sozinho: lançar, vincular e ignorar são decisões de uma pessoa (rotas da D6), e o
 * pagamento é o lote com alçada (E8).
 *
 * Sem parceiro (PAYMENT_BATCH_PROVIDER=none, ou sem a chave da subconta da empresa, ou Asaas real sem fonte de
 * DDA): não faz nada e não falha ("Pronto, aguardando credencial"). Dados pelo papel dz23_app (DATABASE_URL,
 * RLS da empresa da rodada); nenhum privilégio novo para dz23_scheduler. Trilha como sistema (`sistema:dda`)
 * na transação da sincronização.
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { ddaSyncFinanceJob } from '../banking/dda/dda-sync.job.js';
 *   … FINANCE_JOBS = [..., ddaSyncFinanceJob];
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { integrationPaymentConnections } from '../../payments/payment-connections.js';
import { createDdaPartnerResolver, DDA_SYSTEM_ACTOR, DdaError, DdaService } from './dda.service.js';
import { postgresDdaBackend } from './index.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { PartnerEnv } from '../../payments/partner/index.js';
import type { DdaContext } from './dda.service.js';

export const DDA_SYNC_JOB = 'dda-sync';
export const DDA_SYNC_EVERY_MS = 24 * 60 * 60 * 1000;
export const DDA_SYNC_NOT_BEFORE_HOUR = 7;

export type DdaSyncRuntime = {
  service: Pick<DdaService<unknown>, 'sync'>;
  /** Trilha como sistema na transação da sincronização. Sem ela (teste), nada é gravado na trilha. */
  audit?: DdaContext['audit'];
} | null;

/** Monta a rotina com o ambiente do processo; `null` quando não há parceiro de pagamentos (PAYMENT_BATCH_PROVIDER=none). */
export function defaultDdaSyncRuntime(ctx: FinanceJobContext): DdaSyncRuntime {
  const config = ConfigService.fromEnv();
  if (config.get('PAYMENT_BATCH_PROVIDER') === 'none') return null;
  const secret = config.get('PARTNER_WEBHOOK_SECRET');
  const env: PartnerEnv = {
    PAYMENT_BOLETO_PROVIDER: config.get('PAYMENT_BOLETO_PROVIDER'),
    PAYMENT_BATCH_PROVIDER: config.get('PAYMENT_BATCH_PROVIDER'),
    PARTNER_API_BASE_URL: config.get('PARTNER_API_BASE_URL'),
    PARTNER_SIMULATOR_URL: config.get('PARTNER_SIMULATOR_URL'),
    ...(secret ? { PARTNER_WEBHOOK_SECRET: secret } : {}),
  };
  const connections = integrationPaymentConnections(new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  }));
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${DDA_SYNC_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const service = new DdaService<DatabaseTransaction>({
    backend: postgresDdaBackend(ctx.database),
    partner: createDdaPartnerResolver({ env, connections }),
    now: () => ctx.now,
    timeZone: ctx.timeZone,
  });
  return {
    service: service as unknown as Pick<DdaService<unknown>, 'sync'>,
    audit: async (event, transaction) => {
      const { scope: _scope, ...rest } = event;
      await recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...rest, scope: ctx.scope, actorKind: 'system', actorId: DDA_SYSTEM_ACTOR }, transaction);
    },
  };
}

export function createDdaSyncJob(build: (ctx: FinanceJobContext) => DdaSyncRuntime): FinanceJob {
  return {
    name: DDA_SYNC_JOB,
    everyMs: DDA_SYNC_EVERY_MS,
    notBeforeHour: DDA_SYNC_NOT_BEFORE_HOUR,
    // F3-FUSO: uma vez por dia de negócio da empresa, a partir das 7h LOCAIS dela.
    oncePerBusinessDay: true,
    async run(ctx) {
      let runtime: DdaSyncRuntime;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção): falha a rotina com o código.
        throw Object.assign(new Error('DDA_SYNC_JOB_CONFIG_INVALID'), { code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'DDA_SYNC_JOB_CONFIG_INVALID' });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      const audit = runtime.audit ?? (async () => undefined);
      try {
        const report = await runtime.service.sync({ scope: ctx.scope, actorId: DDA_SYSTEM_ACTOR, access: 'system', audit });
        if (report.created > 0 || report.paid > 0) ctx.logger.info({ job: DDA_SYNC_JOB, created: report.created, paid: report.paid }, 'dda');
        return { processed: report.created + report.paid, failed: report.skipped };
      } catch (error) {
        // Empresa sem parceiro (sem chave da subconta) ou parceiro sem fonte de DDA: aguardando credencial, não é falha.
        if (error instanceof DdaError && error.code === 'PAYMENT_PARTNER_NOT_CONFIGURED') return { processed: 0, failed: 0 };
        throw error;
      }
    },
  };
}

export const ddaSyncFinanceJob: FinanceJob = createDdaSyncJob(defaultDdaSyncRuntime);
