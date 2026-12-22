import { z } from 'zod';

import { COMPARISON_MODES } from '../../../../shared/src/report-compare.js';
import { PERIOD_PRESETS } from '../../../../shared/src/report-period.js';
import { ReportBuilderError } from './dataset.types.js';

import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { PeriodPreset } from '../../../../shared/src/report-period.js';

/*
 * F6-B3 (REQ-F6-010; ADR-0009 §2.7): a definição de um relatório personalizado é JSON validado por zod ESTRITO (campo
 * desconhecido → inválido). Só chaves de lista fechada (`^[a-z][a-z0-9_]{1,59}$`) para dimensões, medidas, filtros e
 * ordenação; o compilador confere depois que cada chave existe NO CONJUNTO. Valores de filtro são texto curto, datas ou
 * listas limitadas, e só viram PARÂMETRO do SQL (nunca texto do SQL). Limites: 0–2 dimensões, 1–6 medidas, 0–10 filtros,
 * até 3 ordenações, até 100 valores por lista, definição inteira até 16 kB (o mesmo `CHECK` de `report_definitions`, B1).
 */

export const DEFINITION_LIMITS = Object.freeze({
  maxDimensions: 2,
  minMeasures: 1,
  maxMeasures: 6,
  maxFilters: 10,
  maxSorts: 3,
  maxListValues: 100,
  maxValueLength: 120,
  maxTextContains: 80,
  maxDefinitionBytes: 16_384,
});

const FIELD_KEY = /^[a-z][a-z0-9_]{1,59}$/u;
const DATASET_KEY = /^[a-z_]{3,60}$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;
/** Caractere de controle (inclui o NUL, que o Postgres recusa em texto): nunca entra num valor de filtro. */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const fieldKey = z.string().regex(FIELD_KEY);
const isoDate = z.string().regex(ISO_DATE);
const filterText = (max: number) => z.string().min(1).max(max).refine((value) => !hasControlChar(value) && value.trim() !== '');

/** Presets que a definição aceita (o `personalizado` é o par `from`/`to`). */
const DEFINITION_PRESETS = PERIOD_PRESETS.filter((preset) => preset !== 'personalizado') as [Exclude<PeriodPreset, 'personalizado'>, ...Array<Exclude<PeriodPreset, 'personalizado'>>];

/**
 * Comparações que a definição aceita, como tupla para o `z.enum` (FIX-F6-W2: sem cast duplo). É a MESMA lista fechada
 * de `COMPARISON_MODES`; se uma mudar sem a outra, o módulo não carrega.
 */
const DEFINITION_COMPARISONS = ['nenhuma', 'periodo_anterior', 'ano_anterior'] as const satisfies readonly ComparisonMode[];
if (DEFINITION_COMPARISONS.length !== COMPARISON_MODES.length
  || !COMPARISON_MODES.every((mode) => (DEFINITION_COMPARISONS as readonly ComparisonMode[]).includes(mode))) {
  throw new Error('REPORT_DEFINITION_COMPARISONS_DRIFT');
}

const filterSchema = z.discriminatedUnion('op', [
  z.strictObject({ key: fieldKey, op: z.literal('em_lista'), values: z.array(filterText(DEFINITION_LIMITS.maxValueLength)).min(1).max(DEFINITION_LIMITS.maxListValues) }),
  z.strictObject({ key: fieldKey, op: z.literal('igual'), value: filterText(DEFINITION_LIMITS.maxValueLength) }),
  z.strictObject({ key: fieldKey, op: z.literal('intervalo_data'), from: isoDate, to: isoDate }),
  z.strictObject({ key: fieldKey, op: z.literal('texto_contem'), text: filterText(DEFINITION_LIMITS.maxTextContains) }),
]);

const periodSchema = z.union([
  z.strictObject({ preset: z.enum(DEFINITION_PRESETS) }),
  z.strictObject({ from: isoDate, to: isoDate }),
]);

const unique = (values: readonly string[]) => new Set(values).size === values.length;

export const reportDefinitionSchema = z.strictObject({
  dataset: z.string().regex(DATASET_KEY),
  dimensions: z.array(fieldKey).max(DEFINITION_LIMITS.maxDimensions).default([]),
  measures: z.array(fieldKey).min(DEFINITION_LIMITS.minMeasures).max(DEFINITION_LIMITS.maxMeasures),
  filters: z.array(filterSchema).max(DEFINITION_LIMITS.maxFilters).default([]),
  sort: z.array(z.strictObject({ key: fieldKey, direction: z.enum(['asc', 'desc']) })).max(DEFINITION_LIMITS.maxSorts).default([]),
  period: periodSchema,
  comparison: z.enum(DEFINITION_COMPARISONS).default('nenhuma'),
}).superRefine((definition, context) => {
  if (!unique(definition.dimensions)) context.addIssue({ code: 'custom', path: ['dimensions'], message: 'repetida' });
  if (!unique(definition.measures)) context.addIssue({ code: 'custom', path: ['measures'], message: 'repetida' });
  if (!unique(definition.filters.map((filter) => filter.key))) context.addIssue({ code: 'custom', path: ['filters'], message: 'repetido' });
  if (!unique(definition.sort.map((sort) => sort.key))) context.addIssue({ code: 'custom', path: ['sort'], message: 'repetida' });
  const columns = new Set([...definition.dimensions, ...definition.measures]);
  definition.sort.forEach((sort, index) => {
    if (!columns.has(sort.key)) context.addIssue({ code: 'custom', path: ['sort', index, 'key'], message: 'fora do resultado' });
  });
});

export type ReportDefinition = z.infer<typeof reportDefinitionSchema>;
export type ReportDefinitionFilter = ReportDefinition['filters'][number];

/**
 * Valida a definição vinda de fora. Inválida → `400 REPORT_DEFINITION_INVALID` em português; `details.issues` traz só o
 * caminho e o código de cada problema (no máximo 10), nunca o texto que o usuário mandou.
 */
export function parseReportDefinition(raw: unknown): ReportDefinition {
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(raw) ?? '', 'utf8');
  } catch {
    throw new ReportBuilderError('REPORT_DEFINITION_INVALID', { issues: [{ path: '', code: 'not_json' }] });
  }
  if (size > DEFINITION_LIMITS.maxDefinitionBytes) {
    throw new ReportBuilderError('REPORT_DEFINITION_INVALID', { issues: [{ path: '', code: 'too_big' }], maxBytes: DEFINITION_LIMITS.maxDefinitionBytes });
  }
  const parsed = reportDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 10).map((issue) => ({
      path: issue.path.map((part) => (typeof part === 'number' ? String(part) : String(part).slice(0, 40))).join('.').slice(0, 80),
      code: issue.code,
    }));
    throw new ReportBuilderError('REPORT_DEFINITION_INVALID', { issues });
  }
  return parsed.data;
}
