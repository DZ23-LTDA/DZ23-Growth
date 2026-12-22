import { purchasesReport } from './purchases.report.js';

import type { AnyLibraryReport } from '../engine/index.js';

/*
 * F6-B2 (REQ-F6-012): a biblioteca de relatórios. ARQUIVO DE JUNÇÃO a partir da B2: só o coordenador edita. Cada tarefa
 * da Parte C (C1–C6) escreve o seu relatório em `library/<nome>.report.ts` (leitor em `<nome>.reader.ts`, que só lê no
 * `tx` recebido) e entrega no relatório da tarefa a linha exata que entra aqui:
 *   import { PURCHASES_REPORT } from './purchases.report.js';   e   PURCHASES_REPORT,   dentro da lista.
 * O plugin `plugins/reports-library.ts` confere a lista ao subir (chave única `^[a-z][a-z0-9_]{2,60}$`, módulo do
 * catálogo de módulos, título). O relatório de teste `sintetico_teste` existe só no app de teste (não entra aqui).
 */
export const REPORTS_LIBRARY: readonly AnyLibraryReport[] = Object.freeze<AnyLibraryReport[]>([
  purchasesReport,
  // cada tarefa C* entrega a sua linha, ex.: PURCHASES_REPORT,
]);
