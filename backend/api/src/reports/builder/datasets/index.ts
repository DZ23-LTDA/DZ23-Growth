import { COMPRAS_RECEBIMENTOS_DATASET } from './compras-recebimentos.dataset.js';
import { CONTRATOS_DATASET } from './contratos.dataset.js';
import { MOVIMENTOS_ESTOQUE_DATASET } from './movimentos-estoque.dataset.js';
import { TITULOS_FINANCEIROS_DATASET } from './titulos-financeiros.dataset.js';
import { VENDAS_ITENS_DATASET } from './vendas-itens.dataset.js';

import type { Dataset } from '../dataset.types.js';

/*
 * F6-B3 (REQ-F6-010; ADR-0009 §2.7): os conjuntos de dados do construtor. ARQUIVO DE JUNÇÃO a partir da B3: só o
 * coordenador edita; tarefa que cria conjunto novo entrega a linha (import + entrada na lista). `report-datasets.test.ts`
 * confere chave única, acesso declarado, base com inquilino/empresa e `metricKey` em toda medida.
 */

export const REPORT_DATASETS: readonly Dataset[] = Object.freeze<Dataset[]>([
  VENDAS_ITENS_DATASET,
  TITULOS_FINANCEIROS_DATASET,
  MOVIMENTOS_ESTOQUE_DATASET,
  COMPRAS_RECEBIMENTOS_DATASET,
  CONTRATOS_DATASET,
]);

const BY_KEY: ReadonlyMap<string, Dataset> = new Map(REPORT_DATASETS.map((dataset) => [dataset.key, dataset]));

/** O conjunto da chave (só chave declarada; `undefined` para o resto — o chamador decide 400/404). */
export function datasetByKey(key: string): Dataset | undefined {
  return typeof key === 'string' ? BY_KEY.get(key) : undefined;
}
