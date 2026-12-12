import { postgresCertificateStore } from './certificate-metadata.repository.js';
import { scanCertificateExpiry } from './certificate.service.js';

import type { DatabaseService } from '../../database/index.js';

/**
 * F4-D6: rotina `certificados-vencendo` do worker fiscal, uma vez por dia de negócio de cada empresa, a partir das 8h
 * locais. Para o certificado A1 atual de cada estabelecimento, grava o alerta de 30, 15, 7 ou 1 dia(s) uma vez cada
 * (`fiscal_certificate_expiry_alerts`, fonte do sino da I7: "certificado vence em breve", como na Conta Azul). Dados
 * pelo papel dz23_app (RLS da empresa da rodada); nenhum privilégio novo para dz23_scheduler. Não lê nem decifra
 * segredo: só datas e ids.
 *
 * O formato é o de `FinanceJob` (`scheduler/finance-worker.runtime.ts`): o worker fiscal da D4
 * (`scheduler/fiscal-worker.runtime.ts`) usa o mesmo contrato. Junção (`scheduler/fiscal-jobs.ts`):
 *   import { certificateExpiryFiscalJob } from '../fiscal/certificates/certificate-expiry.job.js';
 *   … FISCAL_JOBS = [..., certificateExpiryFiscalJob];
 */
export const CERTIFICATE_EXPIRY_JOB = 'certificados-vencendo';

export type CertificateExpiryJobContext = {
  now: Date;
  scope: { tenantId: string; companyId: string };
  database: DatabaseService;
};

export const certificateExpiryFiscalJob = {
  name: CERTIFICATE_EXPIRY_JOB,
  everyMs: 24 * 60 * 60 * 1000,
  oncePerBusinessDay: true,
  notBeforeHour: 8,
  async run(ctx: CertificateExpiryJobContext): Promise<{ processed: number; failed: number }> {
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const result = await scanCertificateExpiry(postgresCertificateStore(ctx.database), scope, ctx.now);
    return { processed: result.processed, failed: 0 };
  },
} as const;
