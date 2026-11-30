/**
 * F0-D6e (item 4): `npm run billing:reconcile:snapshot-failures [-- --older-than-hours=24 --limit=100]`
 *
 * Lista os checkouts autenticados cuja leitura da assinatura na Stripe falhou e que, mais de
 * N horas depois da última falha, continuam sem assinatura local — sinal de que a Stripe
 * desistiu de reenviar e a empresa pagou sem acesso. Reconciliação é manual: conferir a
 * assinatura no painel da Stripe e reenviar o evento (ou criar a assinatura local).
 *
 * Só lê; não chama a Stripe. Usa DATABASE_SCHEDULER_URL (papel dz23_scheduler, o único que
 * executa a função). Saída JSON; código de saída 1 quando há pendência (para alerta/cron).
 */
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { databaseSnapshotFailureSource, findStaleSnapshotFailures } from '../api/src/billing/index.js';

function numberArg(name: string): number | undefined {
  const raw = process.argv.slice(2).find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`BILLING_RECONCILE_ARG_INVALID:${name}`);
  return value;
}

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);

try {
  const olderThanHours = numberArg('older-than-hours');
  const limit = numberArg('limit');
  const pending = await findStaleSnapshotFailures(databaseSnapshotFailureSource(database.getSchedulerClient()), {
    ...(olderThanHours === undefined ? {} : { olderThanHours }),
    ...(limit === undefined ? {} : { limit }),
  });
  console.log(JSON.stringify({
    ok: pending.length === 0,
    code: pending.length === 0 ? 'BILLING_SNAPSHOT_FAILURES_NONE' : 'BILLING_SNAPSHOT_FAILURES_PENDING',
    pending,
  }, null, 2));
  if (pending.length > 0) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({
    ok: false,
    code: 'BILLING_SNAPSHOT_FAILURES_CHECK_FAILED',
    errorName: error instanceof Error ? error.name : typeof error,
    errorMessage: error instanceof Error && /^[A-Z_]+(:[a-z-]+)?$/u.test(error.message) ? error.message : undefined,
  }, null, 2));
  process.exitCode = 2;
} finally {
  await database.shutdown();
}
