import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { WorkspaceRecordResource } from '../../workspace-records/index.js';

/**
 * O que a pessoa excluiu e nenhuma lei manda guardar. Lista do que PODE sair: recurso novo, ou de nota, financeiro, contrato, compra, estoque,
 * venda, documento, cadastro e trilha, fica de fora até alguém decidir.
 */
export const DELETED_RECORD_RESOURCES = [
  'tasks', 'projects', 'calendar', 'whatsapp', 'automations', 'agents', 'knowledge', 'reports',
] as const satisfies readonly WorkspaceRecordResource[];

export type DeletedRecordsMode = 'simular' | 'real';

export interface DeletedRecordCounts {
  /** Passou do prazo e nada o segura: é o que sai de vez no modo real. */
  expired: number;
  /** Passou do prazo, mas há processo aberto na empresa. O registro não diz de quem é, então qualquer processo o segura. */
  held: number;
  /** Eliminados neste lote (sempre 0 no modo simular). */
  eliminated: number;
}
export interface DeletedRecordsBatch extends DeletedRecordCounts {
  runId: string;
  /** Vencidos que ficaram para o próximo lote. */
  remaining: number;
}

type PurgeScope = { tenantId: string; companyId: string };

/**
 * Um lote da classe 21 (dia da exclusão no fuso da empresa), na função `dz23_private.privacy_purge_deleted_records` (migração 20261229000620):
 * a lista do que pode sair, o prazo da matriz, o processo aberto e o vínculo com venda ou financeiro são conferidos lá dentro.
 */
export const purgeDeletedRecords = (tx: DatabaseTransaction, scope: PurgeScope, mode: DeletedRecordsMode, limit: number) =>
  batchOf(tx, sql`SELECT dz23_private.privacy_purge_deleted_records(${scope.tenantId}, ${scope.companyId}, ${mode}, ${limit}) AS counts`);

/** O texto antigo de conversa da equipe com a Sofia, retirado das listas: mesmo prazo e mesmas travas (migração 20261229000900). */
export const purgeTeamChatTexts = (tx: DatabaseTransaction, scope: PurgeScope, mode: DeletedRecordsMode, limit: number) =>
  batchOf(tx, sql`SELECT dz23_private.privacy_purge_team_chat_texts(${scope.tenantId}, ${scope.companyId}, ${mode}, ${limit}) AS counts`);

async function batchOf(tx: DatabaseTransaction, query: SQL): Promise<DeletedRecordsBatch> {
  const { counts } = (await tx.execute(query)).rows[0] as { counts: unknown };
  return (typeof counts === 'string' ? JSON.parse(counts) : counts) as DeletedRecordsBatch;
}
