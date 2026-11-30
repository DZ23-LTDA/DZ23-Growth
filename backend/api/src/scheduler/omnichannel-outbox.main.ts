/**
 * Entry point do worker dedicado da fila do omnichannel (F0-D8, A06).
 *
 * Roda separado da API (serviço `dz23-worker-omnichannel`, mesma imagem). A lógica e as
 * variáveis de ambiente estão em `omnichannel-outbox.runtime.ts`; este arquivo só liga o
 * processo, no molde de `password-reset-outbox.main.ts`.
 *
 *   npm run worker:omnichannel
 *   OUTBOX_WORKER_ONCE=true npm run worker:omnichannel   # uma rodada e encerra
 */
import { runOmnichannelOutboxWorkerFromProcess } from './omnichannel-outbox.runtime.js';

await runOmnichannelOutboxWorkerFromProcess();
