/**
 * F3-GUARDA / F3-EXPURGO: rotinas da LGPD que rodam no worker do financeiro (`worker:financeiro`). ARQUIVO DE JUNÇÃO
 * do lado da privacidade: o coordenador liga esta lista em `finance-jobs.ts` (uma linha de import e `...PRIVACY_JOBS`).
 *
 *   - `lgpd-expurgo-guarda` (1 vez por dia, por empresa): elimina ao fim da guarda o que a matriz manda eliminar —
 *     em modo SIMULAR por padrão até a dona ratificar a matriz (PEND-07; decisão F3-GUARDA-D1).
 */
import { privacyPurgeFinanceJob } from '../privacy/retention/retention-purge.job.js';

import type { FinanceJob } from './finance-worker.runtime.js';

export const PRIVACY_JOBS: readonly FinanceJob[] = [privacyPurgeFinanceJob];
