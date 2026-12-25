import { sql } from 'drizzle-orm';

import { assertPeriodLimit, resolvePeriod } from '../../../../shared/src/report-period.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { parseReportDefinition } from './definition.schema.js';
import { DIMENSION_COLUMN_KIND, ReportBuilderError } from './dataset.types.js';

import type { SQL } from 'drizzle-orm';
import type { PeriodBasis } from '../../../../shared/src/report-metric.types.js';
import type { Period } from '../../../../shared/src/report-period.js';
import type { AccessDecision } from '../../access-control/access-policy.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { ReportColumn } from '../types.js';
import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure, DatasetScope, DatasetSelection, FilterValue } from './dataset.types.js';
import type { ReportDefinitionFilter } from './definition.schema.js';

/*
 * F6-B3 (REQ-F6-010, REQ-F6-036; ADR-0009 §2.7): compilador da definição do usuário para SQL PARAMETRIZADO.
 *
 * Garantias (provadas em `report-compile.test.ts`):
 * - o texto do SQL só tem pedaços FIXOS do código (do conjunto e daqui); todo valor — inquilino, empresa, quem vê, fuso,
 *   datas, ids, textos — é parâmetro (`$n`, `sql\`${valor}\`` do drizzle); nenhum `sql.raw`;
 * - a chave pedida pelo usuário só serve para ACHAR a dimensão/medida/filtro no conjunto; o apelido que vai ao SQL é a
 *   chave declarada no conjunto (`sql.identifier`), nunca o texto recebido;
 * - ordem das decisões: acesso ao conjunto (403) → forma da definição (400) → chaves da lista fechada (400) → exigência
 *   das medidas (403) → valores e escopo dos filtros (400/403) → guarda do conjunto → período (422) → página (400);
 * - o escopo de quem vê vem do `base(scope)` do conjunto; filtro do usuário entra entre parênteses com `AND` e só
 *   restringe; filtro de unidade/centro de custo fora do escopo → `403 ACCESS_SCOPE_DENIED`;
 * - limites: 0–2 dimensões, 1–6 medidas (esquema), período por dia até 366 dias e por mês até 24 meses, página padrão de
 *   500 linhas e no máximo 5.001 (a exportação na hora pede 5.001 para saber que passou de 5.000). O tempo-limite da
 *   consulta (`SET LOCAL statement_timeout`) é do executor (`runReport`, B2/D1), que roda este SQL numa transação
 *   READ ONLY REPEATABLE READ.
 */

export const BUILDER_ROW_LIMITS = Object.freeze({ defaultLimit: 500, maxLimit: 5001 });

/** Só na exportação: até 50.001 linhas numa leitura (o teto do arquivo é 50.000; a linha a mais mostra que passou). */
export const BUILDER_EXPORT_MAX_LIMIT = 50_001;

/** Período máximo do construtor quando a consulta é mensal ou sem dimensão de dia (meses do calendário). */
export const BUILDER_MAX_MONTHS = 24;

export interface CompileOptions {
  /** Período a usar no lugar do da definição (ex.: o período anterior da comparação, calculado pelo executor). */
  period?: Period;
  /** Linhas por página (padrão 500, até 5.001; na exportação, até 50.001). */
  limit?: number;
  /** Leitura da exportação: libera o teto `BUILDER_EXPORT_MAX_LIMIT`. */
  forExport?: boolean;
  offset?: number;
}

export interface CompiledDefinition {
  datasetKey: string;
  /** `SELECT … FROM … WHERE … [GROUP BY …] ORDER BY … LIMIT $n OFFSET $n` — só leitura. */
  sql: SQL;
  columns: ReportColumn[];
  period: Period;
  /** Chaves do catálogo das medidas pedidas (o executor confere contra o `METRIC_CATALOG`). */
  metrics: string[];
  metricBases: Record<string, PeriodBasis>;
  limitations: string[];
  /** O escopo de quem vê cortou dados (o envelope mostra "parcial pelo seu acesso"). */
  partial: boolean;
  limit: number;
  offset: number;
}

// ------------------------------------------------------------------------------------------------------------------
// Ajudantes dos conjuntos (só pedaços fixos + parâmetros).
// ------------------------------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** `($1, $2, …)` com cada valor como parâmetro; `uuid` acrescenta `::uuid` a cada um. Lista vazia não é aceita aqui. */
export function sqlList(values: readonly string[], cast?: 'uuid'): SQL {
  if (values.length === 0) throw new Error('sqlList: lista vazia (o chamador decide a condição de lista vazia).');
  return sql.join(values.map((value) => (cast === 'uuid' ? sql`${value}::uuid` : sql`${value}`)), sql`, `);
}

/**
 * Unidades que quem vê enxerga, falhando FECHADO: `'all'` só para o dono; para os demais, lista dos ids válidos (em
 * minúsculas, sem repetição); `'all'`/`null`/malformado de quem não é dono → lista vazia ("só registros sem unidade").
 */
export function visibleUnitIds(scope: Pick<DatasetScope, 'isOwner' | 'businessUnitIds'>): 'all' | string[] {
  const units = scope.businessUnitIds;
  if (scope.isOwner === true && (units === 'all' || units === null)) return 'all';
  if (!Array.isArray(units)) return [];
  return [...new Set(units.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()).filter(isUuid))];
}

/**
 * Condição de unidade de negócio sobre a coluna (lição da F5): dono → nenhuma; lista vazia → `coluna IS NULL` (só
 * registros sem unidade, NUNCA "sem filtro"); lista → `(coluna IS NULL OR coluna IN ($…))`.
 */
export function unitScopeCondition(column: SQL, scope: Pick<DatasetScope, 'isOwner' | 'businessUnitIds'>): SQL | null {
  const units = visibleUnitIds(scope);
  if (units === 'all') return null;
  if (units.length === 0) return sql`${column} IS NULL`;
  return sql`(${column} IS NULL OR ${column} IN (${sqlList(units, 'uuid')}))`;
}

/** As unidades pedidas no filtro estão todas no escopo de quem vê? (o dono pode pedir qualquer uma). */
export function unitsWithinScope(requested: readonly string[], scope: Pick<DatasetScope, 'isOwner' | 'businessUnitIds'>): boolean {
  const units = visibleUnitIds(scope);
  if (units === 'all') return true;
  return requested.every((id) => units.includes(id.toLowerCase()));
}

function grantsWith(access: EffectiveAccess, resource: AccessResource, action: AccessAction) {
  return Array.isArray(access?.grants)
    ? access.grants.filter((grant) => grant && grant.resource === resource && Array.isArray(grant.actions) && grant.actions.includes(action))
    : [];
}

/** Todas as concessões da ação no recurso são "só os seus" (e quem vê não é o dono). */
export function isOwnOnly(access: EffectiveAccess, resource: AccessResource, action: AccessAction = 'view'): boolean {
  if (access?.isOwner === true) return false;
  const grants = grantsWith(access, resource, action);
  return grants.length > 0 && grants.every((grant) => grant.ownOnly === true);
}

/** Tem a ação no recurso SEM "só os seus" (ou é o dono). */
export function hasCompanyWide(access: EffectiveAccess, resource: AccessResource, action: AccessAction = 'view'): boolean {
  if (access?.isOwner === true) return true;
  return grantsWith(access, resource, action).some((grant) => grant.ownOnly !== true);
}

/** Acesso de conjunto com dono por registro: basta a ação (o "só os seus" vira filtro no `base`). */
export function accessWithOwnerFilter(actorId: string, access: EffectiveAccess, resource: AccessResource): AccessDecision {
  return decideAccess(actorId, access, { resource, action: 'view' });
}

/**
 * Acesso de conjunto da empresa inteira, sem dono por registro (como `requireCompanyWideAccess`): a ação e ao menos uma
 * concessão livre; só "só os seus" → `ACCESS_OWN_ONLY` (falha fechada: não há o que filtrar).
 */
export function companyWideDatasetAccess(actorId: string, access: EffectiveAccess, resource: AccessResource): AccessDecision {
  const decision = decideAccess(actorId, access, { resource, action: 'view' });
  if (!decision.allowed) return decision;
  return hasCompanyWide(access, resource) ? { allowed: true } : { allowed: false, code: 'ACCESS_OWN_ONLY' };
}

/** Padrão do `ILIKE` "contém": `%` e `_` e a barra viram literais (escapados com `\`). */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
}

/** Filtro `em_lista`/`igual` de uuids sobre uma coluna uuid. */
export function uuidInFilter(column: SQL): (value: FilterValue) => SQL {
  return (value) => sql`${column} IN (${sqlList(valuesOf(value), 'uuid')})`;
}

/** Filtro `em_lista`/`igual` de texto de lista fechada sobre uma coluna texto. */
export function textInFilter(column: SQL): (value: FilterValue) => SQL {
  return (value) => sql`${column} IN (${sqlList(valuesOf(value))})`;
}

/** Filtro `intervalo_data` sobre uma coluna `date`. */
export function dateRangeFilter(column: SQL): (value: FilterValue) => SQL {
  return (value) => {
    if (value.kind !== 'intervalo_data') throw new Error('dateRangeFilter: valor que não é intervalo de datas.');
    return sql`${column} BETWEEN ${value.from}::date AND ${value.to}::date`;
  };
}

/** Filtro `texto_contem` (sem diferença de maiúsculas) sobre uma coluna texto. */
export function textContainsFilter(column: SQL): (value: FilterValue) => SQL {
  return (value) => {
    if (value.kind !== 'texto_contem') throw new Error('textContainsFilter: valor que não é texto.');
    return sql`${column} ILIKE ${value.pattern} ESCAPE '\\'`;
  };
}

/** Os valores de `em_lista`/`igual` (um só no `igual`). */
export function valuesOf(value: FilterValue): readonly string[] {
  if (value.kind === 'em_lista') return value.values;
  if (value.kind === 'igual') return [value.value];
  throw new Error('valuesOf: filtro sem lista de valores.');
}

/**
 * Quantidade `numeric` com mais de 3 casas → milésimos inteiros arredondados por NBR 5891 (metade para o par), em SQL.
 * `expr` é uma coluna/expressão FIXA do conjunto. Ex.: 1,0005 → 1000 (par); 1,0015 → 1002.
 */
export function milliHalfEven(expr: SQL): SQL {
  const scaled = sql`(${expr} * 1000)`;
  return sql`(CASE WHEN abs(${scaled} - trunc(${scaled})) = 0.5 THEN trunc(${scaled}) + abs(mod(trunc(${scaled}), 2)) * sign(${scaled}) ELSE round(${scaled}) END)::bigint`;
}

// ------------------------------------------------------------------------------------------------------------------
// Compilação.
// ------------------------------------------------------------------------------------------------------------------

function invalid(details: Record<string, unknown>): ReportBuilderError {
  return new ReportBuilderError('REPORT_DEFINITION_INVALID', details);
}

function assertScope(scope: DatasetScope): void {
  for (const field of ['tenantId', 'companyId', 'actorId', 'timeZone', 'today'] as const) {
    if (typeof scope?.[field] !== 'string' || scope[field].trim() === '') {
      throw new Error(`compileDefinition: escopo sem ${field} (erro de programação: o executor monta o escopo no servidor).`);
    }
  }
}

function findByKey<T extends { key: string }>(list: readonly T[], key: string): T | undefined {
  return list.find((item) => item.key === key);
}

function filterValueOf(filter: DatasetFilter, requested: ReportDefinitionFilter, index: number): FilterValue {
  if (requested.op !== filter.kind) throw invalid({ path: `filters.${index}.op`, filter: filter.key, expected: filter.kind });
  const path = { path: `filters.${index}`, filter: filter.key };
  if (requested.op === 'intervalo_data') {
    if (filter.valueType !== 'data' || !ISO_DATE.test(requested.from) || !ISO_DATE.test(requested.to)) throw invalid(path);
    // Datas reais e de ≤ até: `resolvePeriod` valida (422 REPORT_PERIOD_INVALID em português).
    const range = resolvePeriod({ preset: 'personalizado', from: requested.from, to: requested.to }, requested.from);
    return { kind: 'intervalo_data', from: range.from, to: range.to };
  }
  if (requested.op === 'texto_contem') {
    if (filter.valueType !== 'texto') throw invalid(path);
    return { kind: 'texto_contem', pattern: containsPattern(requested.text) };
  }
  const raw = requested.op === 'em_lista' ? requested.values : [requested.value];
  let values: string[];
  if (filter.valueType === 'uuid') {
    values = raw.map((value) => value.toLowerCase());
    if (!values.every(isUuid)) throw invalid(path);
  } else if (filter.valueType === 'lista_fechada') {
    const allowed = filter.allowedValues ?? [];
    if (!raw.every((value) => allowed.includes(value))) throw invalid(path);
    values = [...raw];
  } else {
    throw invalid(path);
  }
  values = [...new Set(values)];
  return requested.op === 'em_lista' ? { kind: 'em_lista', values } : { kind: 'igual', value: values[0]! };
}

function aggregateSql(measure: DatasetMeasure): SQL {
  const { fn, expr } = measure.aggregate;
  switch (fn) {
    case 'sum':
      return sql`COALESCE(SUM(${expr}), 0)::bigint`;
    case 'count':
      return sql`COUNT(${expr})::bigint`;
    case 'count_distinct':
      return sql`COUNT(DISTINCT ${expr})::bigint`;
    default: {
      const received: unknown = fn;
      throw new Error(`compileDefinition: agregação fora da lista fechada (${String(received)}).`);
    }
  }
}

function periodCondition(dataset: Dataset, scope: DatasetScope, period: Period): SQL {
  const column = dataset.periodColumn(scope);
  if (dataset.periodGrain === 'mes') return sql`${column} BETWEEN ${period.from.slice(0, 7)} AND ${period.to.slice(0, 7)}`;
  return sql`${column} BETWEEN ${period.from}::date AND ${period.to}::date`;
}

function pageOf(options: CompileOptions | undefined): { limit: number; offset: number } {
  const limit = options?.limit ?? BUILDER_ROW_LIMITS.defaultLimit;
  const offset = options?.offset ?? 0;
  const maxLimit = options?.forExport === true ? BUILDER_EXPORT_MAX_LIMIT : BUILDER_ROW_LIMITS.maxLimit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit || !Number.isSafeInteger(offset) || offset < 0) {
    throw new ReportBuilderError('REPORT_PAGE_INVALID', { limit: Number.isFinite(limit) ? limit : null, offset: Number.isFinite(offset) ? offset : null });
  }
  return { limit, offset };
}

/**
 * Compila a definição (JSON cru ou já validado — é validada aqui de novo) para o SQL parametrizado de UMA leitura, com o
 * acesso de quem vê (`scope`, montado no servidor). Não executa nada: a execução (transação só leitura, tempo-limite,
 * comparação, envelope) é da D1 sobre o motor da B2.
 */
export function compileDefinition(dataset: Dataset, definition: unknown, scope: DatasetScope, options?: CompileOptions): CompiledDefinition {
  assertScope(scope);

  // 1) Acesso ao conjunto ANTES de olhar a definição (quem não pode recebe 403 primeiro, nunca 400).
  const decision = dataset.access(scope.actorId, scope.access);
  if (!decision.allowed) throw new ReportBuilderError('REPORT_DATASET_DENIED', { dataset: dataset.key, reason: decision.code });

  // 2) Forma (zod estrito) e conjunto certo.
  const parsed = parseReportDefinition(definition);
  if (parsed.dataset !== dataset.key) throw invalid({ path: 'dataset' });

  // 3) Chaves só da lista fechada do conjunto.
  const dimensions: DatasetDimension[] = parsed.dimensions.map((key, index) => {
    const found = findByKey(dataset.dimensions, key);
    if (!found) throw invalid({ path: `dimensions.${index}` });
    return found;
  });
  const measures: DatasetMeasure[] = parsed.measures.map((key, index) => {
    const found = findByKey(dataset.measures, key);
    if (!found) throw invalid({ path: `measures.${index}` });
    return found;
  });
  const filters = parsed.filters.map((requested, index) => {
    const found = findByKey(dataset.filters, requested.key);
    if (!found) throw invalid({ path: `filters.${index}.key` });
    return { filter: found, requested, index };
  });

  // 4) Exigência de acesso de cada medida (custo, financeiro livre): 403, nunca a coluna vazia em silêncio.
  for (const measure of measures) {
    if (measure.requires && !measure.requires.allowed(scope)) {
      throw new ReportBuilderError('REPORT_DATASET_DENIED', { dataset: dataset.key, measure: measure.key, reason: measure.requires.reason });
    }
  }

  // 5) Valores dos filtros (tipo do valor) e escopo (unidade, centro de custo).
  const filterValues = filters.map(({ filter, requested, index }) => {
    const value = filterValueOf(filter, requested, index);
    if (filter.withinScope && !filter.withinScope(value, scope)) {
      throw new ReportBuilderError('ACCESS_SCOPE_DENIED', { dataset: dataset.key, filter: filter.key });
    }
    return { filter, value };
  });

  // 6) Guarda do conjunto (ex.: direção dos títulos que quem vê não enxerga).
  const selection: DatasetSelection = { dimensions: dimensions.map((d) => d.key), measures: measures.map((m) => m.key),
    filters: filterValues.map(({ filter, value }) => ({ key: filter.key, value })) };
  dataset.guard?.(selection, scope);

  // 7) Período: do executor (comparação) ou da definição pelo "hoje" da empresa; limites de tamanho.
  const period = options?.period
    ? resolvePeriod({ preset: 'personalizado', from: options.period.from, to: options.period.to }, scope.today)
    : 'preset' in parsed.period
      ? resolvePeriod({ preset: parsed.period.preset }, scope.today)
      : resolvePeriod({ preset: 'personalizado', from: parsed.period.from, to: parsed.period.to }, scope.today);
  const daily = dimensions.some((dimension) => dimension.kind === 'data');
  assertPeriodLimit(period, daily ? 'dia' : 'mes', BUILDER_MAX_MONTHS);

  // 8) Página.
  const { limit, offset } = pageOf(options);

  // 9) Montagem (apelidos = chaves DECLARADAS no conjunto).
  const selectList = sql.join([
    ...dimensions.map((dimension) => sql`${dimension.sql} AS ${sql.identifier(dimension.key)}`),
    ...measures.map((measure) => sql`${aggregateSql(measure)} AS ${sql.identifier(measure.key)}`),
  ], sql`, `);
  const where = sql.join([
    dataset.base(scope, period, selection),
    sql`(${periodCondition(dataset, scope, period)})`,
    ...filterValues.map(({ filter, value }) => sql`(${filter.sql(value, scope)})`),
  ], sql` AND `);
  const groupBy = dimensions.flatMap((dimension) => {
    const label = dimension.sortKey ?? dimension.sql;
    return dimension.groupKey ? [label, dimension.groupKey] : [label];
  });
  const orderBy = [
    ...parsed.sort.map((sort) => {
      const declared = findByKey(dimensions, sort.key) ?? findByKey(measures, sort.key);
      if (!declared) throw invalid({ path: 'sort' });
      const column = 'sortKey' in declared && declared.sortKey ? declared.sortKey : sql.identifier(declared.key);
      return sort.direction === 'desc' ? sql`${column} DESC` : sql`${column} ASC`;
    }),
    ...groupBy.map((expression) => sql`${expression} ASC`),
  ];

  const query = sql.join([
    sql`SELECT ${selectList}`,
    where,
    ...(groupBy.length > 0 ? [sql`GROUP BY ${sql.join(groupBy, sql`, `)}`] : []),
    ...(orderBy.length > 0 ? [sql`ORDER BY ${sql.join(orderBy, sql`, `)}`] : []),
    sql`LIMIT ${limit} OFFSET ${offset}`,
  ], sql` `);

  const columns: ReportColumn[] = [
    ...dimensions.map((dimension) => ({ key: dimension.key, label: dimension.label, kind: DIMENSION_COLUMN_KIND[dimension.kind] })),
    ...measures.map((measure) => ({ key: measure.key, label: measure.label, kind: measure.kind, metricKey: measure.metricKey })),
  ];
  const metrics = [...new Set(measures.map((measure) => measure.metricKey))];

  return {
    datasetKey: dataset.key,
    sql: query,
    columns,
    period,
    metrics,
    metricBases: Object.fromEntries(metrics.map((key) => [key, dataset.periodBasis])),
    limitations: [...dataset.limitations],
    partial: dataset.partial(scope),
    limit,
    offset,
  };
}
