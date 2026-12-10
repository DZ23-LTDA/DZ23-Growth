/**
 * F3-PDF: rotina `extrato-pdf-expiracao` do worker do financeiro (`worker:financeiro`), uma vez por dia de negócio de
 * cada empresa. Rascunho de extrato em PDF que ficou `extraido` por mais de 30 dias (ninguém conferiu nem descartou) é
 * DESCARTADO e as linhas (que têm o texto do extrato, com nome de quem pagou/recebeu) são apagadas — o lote fica só com
 * números, hash e rótulo, e `concluded_by = sistema:expiracao-rascunho-pdf` diz quem fechou. Até 100 lotes por rodada.
 * Dados pelo papel dz23_app (RLS da empresa da rodada); nenhum privilégio novo para dz23_scheduler.
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { statementPdfExpiryFinanceJob } from '../banking/statements/statement-pdf-expiry.job.js';
 *   … FINANCE_JOBS = [..., statementPdfExpiryFinanceJob];
 */
import { DrizzleStatementPdfRepository } from './statement-pdf.repository.js';
import { StatementPdfService } from './statement-pdf.service.js';
import { StatementImportService } from './statement-import.service.js';
import { DrizzleStatementsRepository } from './statements.repository.js';

import type { FinanceJob } from '../../scheduler/finance-worker.runtime.js';

export const PDF_DRAFT_EXPIRY_JOB = 'extrato-pdf-expiracao';

export const statementPdfExpiryFinanceJob: FinanceJob = {
  name: PDF_DRAFT_EXPIRY_JOB,
  everyMs: 24 * 60 * 60 * 1000,
  oncePerBusinessDay: true,
  async run(ctx) {
    const statements = new DrizzleStatementsRepository(ctx.database);
    const pdfs = new DrizzleStatementPdfRepository(ctx.database);
    const service = new StatementPdfService({ statements, pdfs, importer: new StatementImportService(statements), now: () => ctx.now });
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const processed = await pdfs.transaction(scope, (tx) => service.expireDrafts(tx, scope));
    return { processed, failed: 0 };
  },
};
