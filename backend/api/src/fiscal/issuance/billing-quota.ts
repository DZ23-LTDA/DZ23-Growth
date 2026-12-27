/**
 * F4-FIX-O16 (I-1 da revisão independente): a cota de notas do plano (D18, `fiscalDocumentsPerMonth`) montada a partir da
 * cobrança, igual para a API, a emissão automática e o worker `reconsulta-fiscal`. Sem a cota, o worker não grava a obrigação de
 * devolução quando a reconsulta descobre que a nota nunca saiu (`erro_envio`) nem cumpre as devoluções que ficaram para trás
 * (R-F4-14: "prefere-se repetir a devolução a perdê-la").
 */
import { BillingRepositoryFactory, BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../../billing/index.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { FiscalIssueQuotaPort } from './fiscal-document.types.js';

type MonthlyLimits = Pick<BillingService['limits'], 'assertMonthlyAvailable' | 'consume' | 'refund'>;

/** A porta da cota sobre os limites do plano (chave `fiscalDocumentsPerMonth`). */
export function billingFiscalQuota(limits: MonthlyLimits): FiscalIssueQuotaPort {
  return {
    assertAvailable: (scope, options) => limits.assertMonthlyAvailable({ ...scope, ...options, key: 'fiscalDocumentsPerMonth' }),
    consume: async (scope, options) => { await limits.consume({ ...scope, ...options, key: 'fiscalDocumentsPerMonth' }); },
    refund: (scope) => limits.refund({ ...scope, key: 'fiscalDocumentsPerMonth' }),
  };
}

/** A cota no worker (sem o Fastify): a mesma cobrança da API, com o banco do worker. */
export function workerFiscalQuota(config: ConfigService, database: DatabaseService): FiscalIssueQuotaPort {
  const billing = new BillingService(new BillingRepositoryFactory(config, database, {
    fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
  }));
  return billingFiscalQuota(billing.limits);
}
