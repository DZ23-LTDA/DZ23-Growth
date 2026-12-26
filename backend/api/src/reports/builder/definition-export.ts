import { reportFiltersSchema } from '../engine/index.js';
import { isUuid } from './compile.js';
import { REPORT_DATASETS } from './datasets/index.js';
import { reportsItemVisible } from './definitions.service.js';
import { BUILDER_REPORT_KEY, readDefinitionRows, runDefinition } from './run-definition.js';

import type { AnyLibraryReport, MetricLookup, ReportReadExecutor, ReportScope } from '../engine/index.js';
import type { ReportResult } from '../types.js';
import type { DefinitionExportResolver } from '../export/export.service.js';
import type { Dataset } from './dataset.types.js';
import type { DefinitionsRepository } from './definitions.repository.js';
import type { BuilderRow } from './run-definition.js';

/*
 * JUNCAO-W4 (F6-D2 J13 × F6-D1): o relatório PERSONALIZADO como fonte da exportação.
 *
 * O serviço de exportação (D2) pede `(scope, definitionId, version?)` e recebe um relatório executável da biblioteca. Aqui:
 * - a definição é lida com o acesso de QUEM EXPORTA: arquivada, privada de outra pessoa (para quem não edita qualquer uma),
 *   de outra empresa (RLS) ou id fora do formato → `null`, que o serviço transforma no mesmo 404 REPORT_NOT_FOUND;
 * - `version` escolhe a versão gravada em `report_definition_versions` (a exportação aponta a versão do conteúdo); versão
 *   que não existe → `null`; sem versão → a atual;
 * - o acesso do relatório é o do CONJUNTO (`dataset.access`), e o módulo é o módulo da empresa do conjunto (o mapa do plugin
 *   do construtor): sem módulo conhecido → `null`;
 * - `run` executa a definição pelo `runDefinition` da D1 DENTRO da transação de leitura que o motor já abriu (o mesmo `tx`,
 *   o mesmo retrato e o mesmo "gerado em"): nenhuma conexão nova. O período e a página vêm dos filtros da exportação; a
 *   comparação fica desligada (a exportação leva só o período);
 * - FIX-REV-C 1B-1: a primeira página conta e confere até 50.000 linhas (acima, 50.001: o serviço recusa) e fica guardada
 *   pela execução (`ctx`); as páginas seguintes saem de UMA leitura do resto, no mesmo retrato, em vez de repetir a contagem,
 *   os totais e a conferência a cada 500 linhas. Recusa por tamanho nunca lê o resto.
 * Só lê (pasta vigiada pelo "relatório só lê"): a leitura da definição usa a porta do repositório numa transação própria,
 * ANTES da transação de leitura do relatório (nunca aninhada).
 */

export interface DefinitionExportResolverOptions<Tx> {
  repository: DefinitionsRepository<Tx>;
  /** Módulo da empresa de cada conjunto (o mapa `DATASET_WORKSPACE_MODULE` do plugin do construtor). */
  workspaceModuleOf: (dataset: Dataset) => string | undefined;
  /** Conjuntos do construtor. Padrão: `REPORT_DATASETS`. */
  datasets?: readonly Dataset[];
  /** Catálogo da execução. Padrão: o do construtor (`DEFAULT_BUILDER_LOOKUP`). */
  metricLookup?: MetricLookup;
}

type ChosenContent = { name: string; datasetKey: string; definition: Record<string, unknown>; version: number };

export function definitionExportResolver<Tx>(options: DefinitionExportResolverOptions<Tx>): DefinitionExportResolver {
  const datasets = options.datasets ?? REPORT_DATASETS;
  return async (scope: ReportScope, definitionId: string, version?: number) => {
    const id = String(definitionId).toLowerCase();
    if (!isUuid(id)) return null;
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) return null;

    const chosen = await options.repository.transaction(scope, async (tx): Promise<ChosenContent | null> => {
      const current = await options.repository.findDefinition(tx, scope, id);
      if (!current || current.archivedAt !== null || !reportsItemVisible(scope, current)) return null;
      if (version === undefined || version === current.version) {
        return { name: current.name, datasetKey: current.datasetKey, definition: current.definition, version: current.version };
      }
      const stored = (await options.repository.definitionVersions(tx, scope, id)).find((item) => item.version === version);
      return stored ? { name: current.name, datasetKey: stored.datasetKey, definition: stored.definition, version: stored.version } : null;
    });
    if (!chosen) return null;

    const dataset = datasets.find((candidate) => candidate.key === chosen.datasetKey);
    const moduleId = dataset ? options.workspaceModuleOf(dataset) : undefined;
    if (!dataset || moduleId === undefined) return null;

    const heads = new WeakMap<object, { result: ReportResult<BuilderRow>; rest?: Promise<BuilderRow[]> }>();
    const report: AnyLibraryReport = {
      key: BUILDER_REPORT_KEY,
      title: chosen.name,
      module: moduleId,
      access: (actorId, access) => dataset.access(actorId, access),
      filters: reportFiltersSchema({}),
      run: async (ctx, filters) => {
        const { page, pageSize, period } = filters;
        const head = heads.get(ctx);
        const first = head?.result;
        if (head && first?.page && page > 1 && first.page.pageSize === pageSize && first.period.from === period.from && first.period.to === period.to) {
          const total = first.page.total;
          head.rest ??= total > pageSize
            ? readDefinitionRows({ dataset, definition: chosen.definition, scope, period, offset: pageSize, limit: total - pageSize }, ctx.tx)
            : Promise.resolve([]);
          const rest = await head.rest;
          return { ...first, rows: rest.slice((page - 2) * pageSize, (page - 1) * pageSize), page: { page, pageSize, total } };
        }
        // O retrato que o motor já abriu: o mesmo `tx`, o mesmo `dataAsOf` e o mesmo "gerado em" (o envelope é conferido contra eles).
        const sameSnapshot: ReportReadExecutor = { run: (_input, work) => work({ tx: ctx.tx, dataAsOf: new Date(ctx.dataAsOf) }) };
        const result = await runDefinition({
          dataset, definition: chosen.definition, scope, title: chosen.name, forExport: true,
          query: { page, pageSize },
          overrides: { period, comparison: 'nenhuma' },
        }, {
          executor: sameSnapshot,
          now: () => new Date(ctx.generatedAt),
          ...(options.metricLookup ? { metricLookup: options.metricLookup } : {}),
        });
        if (page === 1) heads.set(ctx, { result });
        return result;
      },
    };
    return { report, definitionVersion: chosen.version };
  };
}
