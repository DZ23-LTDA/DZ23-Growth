/**
 * F4-D4: rotina `reconsulta-fiscal` do worker fiscal (`worker:fiscal`, `scheduler/fiscal.main.ts`).
 *
 * A cada minuto, por empresa (lease e marca de frequência do runtime da F3), reconsulta as notas pendentes vencidas
 * (`processando`, `situacao_incerta`, `em_contingencia`, `cancelamento_pendente` e reservas paradas em `enviando` há 5
 * min) com espera de 1, 2, 5, 15 e 60 min, depois de hora em hora até 72 h do início da pendência; então grava o alerta
 * (`fiscal.issue.recheck_alert` + evento `consulta/alerta`) e para. Nunca reenvia nem emite: só consulta (regra 6).
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada); a trilha usa uma requisição sintética do sistema
 * (actorKind `system`), como as rotinas da F3. O provedor vem do roteador da D5 (`FiscalProviderResolver`); até ele ser
 * ligado, a rotina não tem com quem falar e não faz nada.
 */
import { FiscalAccountingRecorder } from '../../accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { returnFinanceEffects } from '../events/returns/return-origin.js';
import { PostgresReturnRequestRepository } from '../events/returns/return.repository.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../settlement/index.js';
import { PostgresTaxCalculationRepository } from '../tax-engine/calculation.repository.js';
import { workerFiscalQuota } from './billing-quota.js';
import { postgresFiscalIssuanceBackend } from './fiscal-document.repository.js';
import { FiscalIssuanceService } from './issuance.service.js';
import { notReadyFiscalComposer } from './manual-origin.js';
import { providerRequestVaultFromSecret } from './provider-request-vault.js';

import type { ReturnRequestRepository } from '../events/returns/return.types.js';
import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalProviderResolver } from './fiscal-document.types.js';
import type { FiscalSystemAudit } from './issuance.service.js';

export const FISCAL_RECHECK_JOB = 'reconsulta-fiscal';
export const FISCAL_RECHECK_EVERY_MS = 60_000;

export interface FiscalRecheckRuntime {
  service: Pick<FiscalIssuanceService<unknown>, 'recheckDue'>;
  audit: FiscalSystemAudit;
}

export function createFiscalRecheckJob(runtime: (ctx: FinanceJobContext) => Promise<FiscalRecheckRuntime | null>): FinanceJob {
  return {
    name: FISCAL_RECHECK_JOB,
    everyMs: FISCAL_RECHECK_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.service.recheckDue(ctx.scope, { audit: built.audit });
      return { processed: report.processed, failed: report.failed };
    },
  };
}

/**
 * Provedores do worker. Junção da D5: o roteador (`fiscal/providers/router.ts`) entra aqui. Sem ele, `null` (nada a
 * consultar; a nota fica pendente e a tela mostra "aguardando o emissor").
 */
type ProvidersFactory = (ctx: FinanceJobContext) => FiscalProviderResolver | null;
const providerFactory: { current: ProvidersFactory } = { current: () => null };

/** Liga o roteador de provedores (D5) ao worker (`fiscal.main.ts` chama antes da primeira rodada). */
export function useFiscalRecheckProviders(factory: ProvidersFactory): void {
  providerFactory.current = factory;
}

/** Monta a rotina com o ambiente do processo. */
export async function defaultFiscalRecheckRuntime(ctx: FinanceJobContext): Promise<FiscalRecheckRuntime | null> {
  const providers = providerFactory.current(ctx);
  if (!providers) return null;
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${FISCAL_RECHECK_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: FiscalSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: 'sistema:reconsulta-fiscal',
  }, tx as DatabaseTransaction | undefined);
  const calculations = new PostgresTaxCalculationRepository();
  // F4-H4: a nota que a reconsulta autoriza retém no título (e a cancelada estorna); a devolução avisa o financeiro.
  const contract = postgresFiscalFinanceContract({ calculations, audit: (event, tx, actor) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, actorKind: 'system', actorId: actor.actorId,
  }, tx) });
  const service = new FiscalIssuanceService({
    backend: postgresFiscalIssuanceBackend(ctx.database),
    // O worker só consulta: não lê origem, não calcula, não emite.
    composer: notReadyFiscalComposer,
    calculations,
    providers,
    // Relógio da rodada (o runtime injeta `ctx.now`).
    clock: { now: () => new Date(ctx.now.getTime()) },
    logger: { error: (payload, message) => ctx.logger.error(payload, message) },
    // F4-E5: o mesmo cofre das rotas (a reconsulta apaga o corpo guardado ao sair da incerteza; nunca reenvia).
    requestVault: providerRequestVaultFromSecret(config.get('JWT_SECRET')),
    // F4-H3: a nota que a reconsulta autoriza ou cancela grava o AccountingEvent na mesma transação.
    accounting: withSettlementEffects(new FiscalAccountingRecorder({ calculations }), contract.settlement),
    returnEffects: returnFinanceEffects(contract.returns, new PostgresReturnRequestRepository() as unknown as ReturnRequestRepository<unknown>),
    // FIX-O16 (I-1): a MESMA cota da API e da emissão automática. Sem ela, a nota que a reconsulta descobre que nunca saiu
    // (`erro_envio`) não gravava a obrigação de devolução e as devoluções que ficaram para trás nunca eram cumpridas (R-F4-14).
    quota: workerFiscalQuota(config, ctx.database),
  });
  return { service, audit };
}

export const fiscalRecheckJob: FinanceJob = createFiscalRecheckJob(defaultFiscalRecheckRuntime);
