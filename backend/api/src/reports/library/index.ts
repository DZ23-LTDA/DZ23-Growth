import { cashFlowReport } from './cash-flow.report.js';
import { cmvReport } from './cmv.report.js';
import { contractsReport } from './contracts.report.js';
import { dreReport } from './dre.report.js';
import { inventoryReport } from './inventory.report.js';
import { kpisReport } from './kpis.report.js';
import { operationalLists } from './operational-lists.report.js';
import { operationalSummaryReport } from './operational-summary.report.js';
import { purchasesReport } from './purchases.report.js';
import { salesReport } from './sales.report.js';
import { stockMovementsReport } from './stock-movements.report.js';

import type { AnyLibraryReport } from '../engine/index.js';

/*
 * F6-B2 (REQ-F6-012): a biblioteca de relatórios. ARQUIVO DE JUNÇÃO a partir da B2: só o coordenador edita. Cada tarefa
 * da Parte C (C1–C6) escreve o seu relatório em `library/<nome>.report.ts` (leitor em `<nome>.reader.ts`, que só lê no
 * `tx` recebido) e entrega no relatório da tarefa a linha exata que entra aqui:
 *   import { operationalLists } from './operational-lists.report.js';
import { operationalSummaryReport } from './operational-summary.report.js';
import { purchasesReport } from './purchases.report.js';   e   purchasesReport,   dentro da lista.
 * O plugin `plugins/reports-library.ts` confere a lista ao subir (chave única `^[a-z][a-z0-9_]{2,60}$`, módulo do
 * catálogo de módulos, título). O relatório de teste `sintetico_teste` existe só no app de teste (não entra aqui).
 */
export const REPORTS_LIBRARY: readonly AnyLibraryReport[] = Object.freeze<AnyLibraryReport[]>([
  purchasesReport,
  cmvReport,
  contractsReport,
  dreReport,
  cashFlowReport,
  salesReport,
  inventoryReport,
  stockMovementsReport,
  kpisReport,
  operationalSummaryReport,
  ...operationalLists,
  // cada tarefa C* entrega a sua linha, ex.: purchasesReport,
]);
