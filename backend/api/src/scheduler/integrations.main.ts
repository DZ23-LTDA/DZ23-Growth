/**
 * F7-B5: processo `integrations`: webhooks de saída (a cada 5 s) e as rotinas de `integrations-jobs.ts` (pedidos das lojas, limpeza das entregas antigas).
 *
 *   npm --prefix backend run worker:integracoes                     # laço
 *   npm --prefix backend run worker:integracoes -- --once           # uma rodada (webhooks e rotinas) e encerra
 *     --job=<nome> (só a rotina, sem webhooks) | --company=<id> [--tenant=<id>] | --force | --interval-ms=<ms>
 *
 * Variáveis: as da API (`DATABASE_URL`, `JWT_SECRET`, `AUDIT_IP_SALT`, as das lojas), `DATABASE_SCHEDULER_URL` (obrigatória: lista das empresas e saúde) e
 * `WEBHOOK_RETENTION_DAYS` (7 a 365; padrão 30). Podem rodar vários processos. Ao parar (SIGTERM), espera os envios em andamento: dar 45 s de prazo.
 */
import { runIntegrationsWorker } from './integrations-worker.runtime.js';

process.exit(await runIntegrationsWorker(process.argv.slice(2)));
