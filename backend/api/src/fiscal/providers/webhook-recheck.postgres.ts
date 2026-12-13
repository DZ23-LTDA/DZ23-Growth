/**
 * F4-D5: "reconsulte a nota X" no Postgres. Dentro do escopo da empresa do token (RLS, papel dz23_app), acha a nota v2
 * pela referência no provedor e, se ela está pendente, põe `next_check_at = now()` (com `row_version + 1`, a regra do
 * gatilho `f4_fiscal_document_guard` da D4). Não toca em estado, prova, resposta do provedor nem contagem de
 * reconsultas: quem consulta e decide é o worker `reconsulta-fiscal` (D4). `enviando` fica de fora (a D4 está no meio
 * do envio; a rotina pega reserva parada depois de 5 min).
 */
import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalProviderId } from './fiscal-provider.port.js';
import type { FiscalRoutingScope } from './router.js';
import type { FiscalRecheckRequestResult, FiscalRecheckRequests } from './webhook-intake.js';

type Executor = { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }> };

/** Estados em que o aviso adianta a reconsulta (os pendentes da D4, menos `enviando`). */
export const WEBHOOK_RECHECK_STATUSES = ['processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente'] as const;

export function postgresFiscalRecheckRequests(database: Pick<DatabaseService, 'withTenantScope'>): FiscalRecheckRequests {
  return {
    async request(scope: FiscalRoutingScope, input: { providerId: FiscalProviderId; reference: string }): Promise<FiscalRecheckRequestResult> {
      if (typeof input.reference !== 'string' || input.reference.length === 0 || input.reference.length > 100) return 'desconhecida';
      return database.withTenantScope(scope, async (tx) => {
        const executor = tx as unknown as Executor;
        const found = await executor.execute(sql`
          SELECT d.id::text AS id, d.canonical_status, (d.next_check_at IS NOT NULL AND d.next_check_at <= pg_catalog.now()) AS due
            FROM public.fiscal_documents AS d
           WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2
             AND d.provider_id = ${input.providerId} AND d.reference = ${input.reference}
           ORDER BY d.attempt DESC
           LIMIT 1
           FOR UPDATE`);
        const row = found.rows[0] as { id: string; canonical_status: string; due: boolean } | undefined;
        if (!row) return 'desconhecida';
        if (!(WEBHOOK_RECHECK_STATUSES as readonly string[]).includes(row.canonical_status)) return 'sem_pendencia';
        if (row.due) return 'ja_agendada';
        await executor.execute(sql`
          UPDATE public.fiscal_documents AS d
             SET next_check_at = pg_catalog.now(), row_version = d.row_version + 1
           WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.id = ${row.id}::uuid`);
        return 'agendada';
      });
    },
  };
}
