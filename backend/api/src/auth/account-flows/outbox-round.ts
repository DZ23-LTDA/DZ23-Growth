import { sql } from 'drizzle-orm';

import type { DatabaseClient } from '../../database/connection/client.js';
import type { OutboxLogger, OutboxWorkerRunResult, PasswordResetOutboxWorker } from './password-reset-outbox.worker.js';

/**
 * Uma rodada de quem entrega os e-mails: devolve reservas vencidas, põe na fila os avisos das chaves de integração que vão parar e entrega.
 * O primeiro e-mail aceito pelo provedor é a prova de que o envio funciona: a partir dele o segundo fator passa a ser exigido, uma vez e
 * sem volta. Por isso só o processo que usa o provedor de verdade chama esta função.
 */
export async function runOutboxRound(
  { worker, database, logger }: { worker: Pick<PasswordResetOutboxWorker, 'reclaimExpiredLeases' | 'runOnce'>; database: Pick<DatabaseClient, 'execute'>; logger: OutboxLogger },
): Promise<OutboxWorkerRunResult> {
  await worker.reclaimExpiredLeases();
  // Um problema nos avisos não segura os outros e-mails; sem aviso entregue, nenhuma chave para.
  await database.execute(sql`SELECT public.second_factor_queue_key_notices(public.second_factor_enforced_since() IS NOT NULL) AS queued`).catch((error: unknown) => {
    logger.error({ event: 'second_factor_key_notices_failed', code: (error as { code?: string }).code }, 'integration key notices were not queued');
  });
  const result = await worker.runOnce();
  if (result.sent > 0) {
    const answer = await database.execute(sql`SELECT public.second_factor_start_enforcement() AS started`);
    if ((answer.rows as Array<{ started: boolean }>)[0]?.started) {
      logger.info({ event: 'second_factor_enforcement_started' }, 'first real e-mail accepted: the second factor is now required');
    }
  }
  return result;
}
