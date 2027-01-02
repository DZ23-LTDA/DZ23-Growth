import { sql } from 'drizzle-orm';

import type { DatabaseClient } from '../../database/connection/client.js';
import type { OutboxLogger, OutboxWorkerRunResult, PasswordResetOutboxWorker } from './password-reset-outbox.worker.js';

const KEYS_CHECK_MS = 60 * 60_000;

/**
 * Uma rodada de quem entrega os e-mails: devolve reservas vencidas, põe na fila os avisos das chaves de integração que vão parar e entrega.
 * O primeiro e-mail aceito pelo provedor é a prova de que o envio funciona: a partir dele o segundo fator passa a ser exigido, uma vez e
 * sem volta. Por isso só o processo que usa o provedor de verdade chama esta função. De hora em hora (`keysCheck`), registra como erro as
 * chaves que passaram 7 dias do prazo sem ninguém receber o aviso: elas param 30 dias depois dele.
 */
export async function runOutboxRound(
  { worker, database, logger, keysCheck }: { worker: Pick<PasswordResetOutboxWorker, 'reclaimExpiredLeases' | 'runOnce'>; database: Pick<DatabaseClient, 'execute'>; logger: OutboxLogger; keysCheck: { at: number } },
): Promise<OutboxWorkerRunResult> {
  await worker.reclaimExpiredLeases();
  // Um problema nos avisos não segura os outros e-mails; sem aviso entregue, nenhuma chave para.
  await database.execute(sql`SELECT public.second_factor_queue_key_notices(public.second_factor_enforced_since() IS NOT NULL) AS queued`).catch((error: unknown) => {
    logger.error({ event: 'second_factor_key_notices_failed', code: (error as { code?: string }).code }, 'integration key notices were not queued');
  });
  if (Date.now() - keysCheck.at >= KEYS_CHECK_MS) {
    keysCheck.at = Date.now();
    const unwarned = await database.execute(sql`SELECT public.second_factor_unwarned_key_creators() AS total`).then(
      (answer) => Number((answer.rows as Array<{ total: number }>)[0]?.total ?? 0),
      (error: unknown) => { logger.error({ event: 'second_factor_unwarned_keys_failed', code: (error as { code?: string }).code }, 'integration keys were not checked'); return 0; },
    );
    if (unwarned > 0) logger.error({ event: 'second_factor_keys_without_notice', creators: unwarned }, 'integration keys overdue for 7 days and no notice was accepted');
  }
  const result = await worker.runOnce();
  if (result.sent > 0) {
    const answer = await database.execute(sql`SELECT public.second_factor_start_enforcement() AS started`);
    if ((answer.rows as Array<{ started: boolean }>)[0]?.started) {
      logger.info({ event: 'second_factor_enforcement_started' }, 'first real e-mail accepted: the second factor is now required');
    }
  }
  return result;
}
