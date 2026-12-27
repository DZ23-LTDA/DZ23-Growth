import { sql } from 'drizzle-orm';

import { retentionTermOf } from './retention-policy.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { WorkspaceRecordResource } from '../../workspace-records/index.js';

/**
 * O que a pessoa excluiu e nenhuma lei manda guardar. Lista do que PODE sair: recurso novo, ou de nota, financeiro, contrato, compra, estoque,
 * venda, documento, cadastro e trilha, fica de fora até alguém decidir.
 */
export const DELETED_RECORD_RESOURCES = [
  'tasks', 'projects', 'calendar', 'whatsapp', 'automations', 'agents', 'knowledge', 'reports',
] as const satisfies readonly WorkspaceRecordResource[];

export interface DeletedRecordCounts {
  /** Passou do prazo e nada o segura: é o que sairia de vez. */
  expired: number;
  /** Passou do prazo, mas há processo aberto na empresa. O registro não diz de quem é, então qualquer processo o segura. */
  held: number;
}

/** Conta, sem alterar nada, os excluídos que passaram do prazo da classe 21 (dia da exclusão no fuso da empresa). */
export async function countDeletedRecords(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, businessDate: string): Promise<DeletedRecordCounts> {
  const days = retentionTermOf('registro_excluido', 'dias');
  const result = await tx.execute(sql`
    SELECT count(*)::int AS total,
           EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                    WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.released_at IS NULL) AS held
      FROM public.workspace_records AS r
      JOIN public.companies AS c ON c.tenant_id = ${scope.tenantId} AND c.id::text = ${scope.companyId}
     WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId}
       AND r.resource IN (${sql.join(DELETED_RECORD_RESOURCES.map((resource) => sql`${resource}`), sql`, `)})
       AND (r.deleted_at AT TIME ZONE c.timezone)::date + ${days}::int < ${businessDate}::date`);
  const row = result.rows[0] as { total: number; held: boolean };
  return row.held ? { expired: 0, held: row.total } : { expired: row.total, held: 0 };
}
