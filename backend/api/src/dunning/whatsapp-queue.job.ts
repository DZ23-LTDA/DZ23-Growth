import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../audit-trail/index.js';
import { ConfigService } from '../config/config.service.js';
import { workerAuditRequest } from '../scheduler/operations-worker.runtime.js';
import { DrizzleDunningRepository } from './dunning.repository.js';
import { DunningConsentService } from './whatsapp-consent.js';
import { DrizzleDunningWhatsappQueue } from './whatsapp-queue.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../scheduler/finance-worker.runtime.js';
import type { DunningSystemAudit } from './dunning.service.js';

export const DUNNING_QUEUE_JOB = 'regua-cobranca-retorno';
export const DUNNING_CONSENT_JOB = 'regua-cobranca-autorizacao';

function systemAuditOf(ctx: FinanceJobContext, job: string): DunningSystemAudit {
  const { env } = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: env.AUDIT_IP_SALT, nodeEnv: env.NODE_ENV });
  return (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, workerAuditRequest(`worker:${job}`), { ...event, scope }, tx as DatabaseTransaction);
}

/** F7-B7 (R-F7-47): traz da fila o resultado das cobranças por WhatsApp. A régua também faz isso antes de cada envio. */
export const dunningQueueFinanceJob: FinanceJob = {
  name: DUNNING_QUEUE_JOB,
  everyMs: 60_000,
  async run(ctx) {
    const queue = new DrizzleDunningWhatsappQueue({ database: ctx.database, repository: new DrizzleDunningRepository(ctx.database), systemAudit: systemAuditOf(ctx, DUNNING_QUEUE_JOB), now: () => ctx.now });
    const report = await ctx.database.withTenantScope(ctx.scope, (tx) => queue.settle(tx, ctx.scope, ctx.now));
    // Resultado incerto ou recusa do provedor é assunto da mensagem, não defeito da rotina.
    return { processed: report.sent + report.failed + report.uncertain + report.returned, failed: 0 };
  },
};

/** F7-B7 (R-F7-48): no primeiro minuto depois do prazo, no dia da empresa, grava que a autorização passou a ser exigida. */
export const dunningConsentDeadlineFinanceJob: FinanceJob = {
  name: DUNNING_CONSENT_JOB,
  everyMs: 86_400_000,
  oncePerBusinessDay: true,
  async run(ctx) {
    const audit = systemAuditOf(ctx, DUNNING_CONSENT_JOB);
    const service = new DunningConsentService((scope, work) => ctx.database.withTenantScope(scope, work), () => ctx.now);
    const turned = await service.expireTransition(ctx.scope, (tx, event) => audit(ctx.scope, { ...event, actorKind: 'system', actorId: `sistema:${DUNNING_CONSENT_JOB}` }, tx));
    return { processed: turned ? 1 : 0, failed: 0 };
  },
};