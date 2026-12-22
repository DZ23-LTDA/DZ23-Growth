/**
 * F6-D2: rotinas do worker de relatórios (`worker:relatorios`). ARQUIVO DE JUNÇÃO a partir daqui (plano da F6): cada tarefa
 * que cria uma rotina de relatórios (E1 envio agendado, H1 conferência) entrega ao coordenador UMA linha (import + item na
 * lista), por exemplo:
 *
 *   import { scheduledDeliveriesReportsJob } from '../reports/schedules/delivery.job.js';
 *   export const REPORTS_JOBS: readonly ReportsJob[] = [..., scheduledDeliveriesReportsJob];
 *
 * Nome em kebab-case e único (e diferente das rotinas do financeiro, do fiscal e de operações); `everyMs` entre 1 min e 31
 * dias; `notBeforeMinuteOfDay` opcional (minuto local da empresa). Nenhuma rotina autoriza envio nem muda dado de domínio:
 * rotina de relatórios só lê, gera arquivo, entrega o que foi autorizado e limpa o que venceu.
 *
 *   exportacoes-pendentes  (D2)  a cada minuto: gera as exportações pedidas em segundo plano, com o acesso de quem pediu
 *   limpeza-exportacoes    (D2)  uma vez por dia de negócio a partir das 03:30: apaga o arquivo vencido (7 dias) e marca expirado
 *   envio-agendado-relatorios  (E1)  a cada 5 minutos: entrega por e-mail (só o link) os envios autorizados
 */
import { exportCleanupReportsJob, pendingExportsReportsJob } from '../reports/export/export-jobs.js';
import { scheduledDeliveriesReportsJob } from '../reports/schedules/delivery.job.js';
import { createReportsWorkerHealthEntry } from './reports-worker.runtime.js';

import type { ReportsJob } from './reports-worker.runtime.js';

export const REPORTS_JOBS: readonly ReportsJob[] = [pendingExportsReportsJob, exportCleanupReportsJob, scheduledDeliveriesReportsJob];

/** Cartão de saúde "Rotinas de relatórios" (junção em `integrations/health/index.ts`). */
export const reportsWorkerHealthEntry = createReportsWorkerHealthEntry(() => REPORTS_JOBS.map((job) => job.name));
