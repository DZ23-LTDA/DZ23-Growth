import { createHash } from 'node:crypto';

import { retentionTermOf } from '../../privacy/retention/retention-policy.js';
import { centsToDecimalString, dateToBrString, localInstant, percentText } from './cells.js';
import { writeCsv } from './csv-writer.js';
import { pdfInputOf, writePdf } from './pdf-writer.js';
import { writeXlsx } from './xlsx-writer.js';
import { restrictedNames } from '../restricted-names.js';

import type { Period, ReconciliationLine, ReconciliationUnit } from '../types.js';
import type { ExportColumn } from './cells.js';

/**
 * F6-D2 (REQ-F6-014, REQ-F6-016, REQ-F6-017; ADR-0009 §2.8): o arquivo exportado — formato, nome, chave do objeto, hash e
 * conteúdo (CSV e XLSX pelos escritores da A5). Funções puras; quem grava e audita é o `export.service.ts`.
 *
 * - Chave do objeto: `tenants/<inquilino>/companies/<empresa>/reports/exports/<id>.<ext>` (o banco recusa outra empresa
 *   no prefixo, B1). Mesmo critério de segmento do `ObjectKeyBuilder` (`[A-Za-z0-9_-]`), que não monta este caminho.
 * - Conteúdo determinístico: o mesmo documento gera os mesmos bytes e o mesmo SHA-256 (gravado na linha e na trilha).
 * - O arquivo traz, além das linhas, o período, "gerado em", "dados até", o fuso, "parcial pelo seu acesso", a
 *   conferência (total do relatório × fonte, diferença) e as limitações. Dinheiro em texto só por `centsToDecimalString`.
 * - PDF (E2): `writePdf`, com os totais do relatório, a empresa, a conferência e as limitações.
 */

export type ReportExportFormat = 'csv' | 'xlsx' | 'pdf';
export const REPORT_EXPORT_FORMATS: readonly ReportExportFormat[] = Object.freeze(['csv', 'xlsx', 'pdf'] as const);

export const EXPORT_CONTENT_TYPES: Readonly<Record<ReportExportFormat, string>> = Object.freeze({
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
});

/** Decisão 12: na hora até 5.000 linhas; acima, pedido em segundo plano. */
export const EXPORT_SYNC_MAX_ROWS = 5_000;
/** Teto do worker (o volume do H2): acima, o pedido falha pedindo período menor. */
export const EXPORT_ASYNC_MAX_ROWS = 50_000;
/** O arquivo vence no prazo da classe 20 da matriz de guarda (7 dias, PEND-94) e a rotina `limpeza-exportacoes` apaga o objeto. */
export const EXPORT_RETENTION_DAYS = retentionTermOf('exportacao_relatorio', 'dias');
export const EXPORT_TTL_MS = EXPORT_RETENTION_DAYS * 86_400_000;
/** Link assinado de 5 minutos, entregue só depois de conferir o acesso de novo. */
export const EXPORT_DOWNLOAD_TTL_SECONDS = 300;
/** Mesmo teto do banco para os filtros gravados no pedido (20261222000400). */
export const EXPORT_MAX_FILTERS_BYTES = 8_192;

const SEGMENT = /^[A-Za-z0-9_-]{1,200}$/u;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const REPORT_KEY = /^[a-z][a-z0-9_]{2,60}$/u;

function invalid(what: string): Error {
  return Object.assign(new Error(`REPORT_EXPORT_KEY_INVALID: ${what} fora do formato`), { code: 'REPORT_EXPORT_KEY_INVALID' });
}

/** A chave do objeto no armazenamento (prefixo do inquilino e da empresa; id e extensão fixos). */
export function exportObjectKey(input: { tenantId: string; companyId: string; exportId: string; format: ReportExportFormat }): string {
  if (!SEGMENT.test(input.tenantId)) throw invalid('inquilino');
  if (!SEGMENT.test(input.companyId)) throw invalid('empresa');
  if (!UUID_TEXT.test(input.exportId)) throw invalid('id da exportação');
  if (!REPORT_EXPORT_FORMATS.includes(input.format)) throw invalid('formato');
  return `tenants/${input.tenantId}/companies/${input.companyId}/reports/exports/${input.exportId}.${input.format}`;
}

/** Nome do arquivo para quem baixa: `relatorio-<chave>-<de>-a-<até>.<ext>` (só ASCII, sem dado do cliente). */
export function exportFileName(input: { reportKey: string; period: Period; format: ReportExportFormat }): string {
  const key = REPORT_KEY.test(input.reportKey) ? input.reportKey : 'personalizado';
  return `relatorio-${key}-${input.period.from}-a-${input.period.to}.${input.format}`;
}

/** JSON com as chaves em ordem (os filtros normalizados: a ordem em que chegaram não muda o hash). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>).sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** O que vai para o arquivo: o envelope do relatório com TODAS as linhas do período. */
export interface ExportDocument {
  title: string;
  reportKey: string;
  period: Period;
  timeZone: string;
  generatedAt: string;
  dataAsOf: string;
  partial: boolean;
  restricted: string[];
  columns: ExportColumn[];
  rows: Array<Record<string, unknown>>;
  /** Totais do relatório, por chave de coluna ou métrica (`null` = sem base ou restrito). Só o PDF os mostra. */
  totals?: Record<string, number | null>;
  /** Nome da empresa, lido no mesmo retrato do relatório. Só o PDF o mostra. */
  companyName?: string | null;
  reconciliation: ReconciliationLine[];
  limitations: string[];
  /** Avisos do período: primeira coisa do rodapé do CSV e da aba "Sobre"; no PDF, logo abaixo do título. */
  notices?: string[];
}

export interface RenderedExport {
  body: Uint8Array;
  contentType: string;
  sha256: string;
  byteSize: number;
  rowCount: number;
}

/** O número da conferência com a unidade dele: quantidade nunca sai como dinheiro. */
function conferenceValue(value: number, unit: ReconciliationUnit = 'centavos'): string {
  if (unit === 'quantidade') return String(value);
  return unit === 'pontos_base' ? percentText(value) : `R$ ${centsToDecimalString(value, ',')}`;
}

/** Aba "Conferência": um trio de colunas por unidade que aparece (só dinheiro = as três de sempre). */
const CONFERENCE_UNITS: ReadonlyArray<{ unit: ReconciliationUnit; kind: ExportColumn['kind']; suffix: string; mark: string }> = Object.freeze([
  { unit: 'centavos', kind: 'centavos', suffix: 'Cents', mark: 'R$' }, { unit: 'quantidade', kind: 'inteiro', suffix: 'Count', mark: 'quantidade' },
  { unit: 'pontos_base', kind: 'pontos_base', suffix: 'Bp', mark: 'percentual' },
]);
function conferenceSheet(lines: readonly ReconciliationLine[]): { name: string; columns: ExportColumn[]; rows: Array<Record<string, unknown>> } {
  const present = new Set(lines.map((line) => line.unit ?? 'centavos'));
  const shown = CONFERENCE_UNITS.filter(({ unit }) => present.has(unit) || (present.size === 0 && unit === 'centavos'));
  return {
    name: 'Conferência',
    columns: [{ key: 'label', label: 'Conferência', kind: 'texto' }, ...shown.flatMap(({ kind, suffix, mark }): ExportColumn[] => [
      { key: `report${suffix}`, label: `Relatório (${mark})`, kind }, { key: `source${suffix}`, label: `Fonte (${mark})`, kind }, { key: `difference${suffix}`, label: `Diferença (${mark})`, kind },
    ]), { key: 'source', label: 'Fonte conferida', kind: 'texto' }],
    rows: lines.map((line) => ({
      label: line.label, source: line.source,
      ...Object.fromEntries(shown.flatMap(({ unit, suffix }) => {
        const own = unit === (line.unit ?? 'centavos');
        return [[`report${suffix}`, own ? line.reportCents : null], [`source${suffix}`, own ? line.sourceCents : null], [`difference${suffix}`, own ? line.differenceCents : null]];
      })),
    })),
  };
}

function periodText(doc: ExportDocument): string {
  return `${dateToBrString(doc.period.from)} a ${dateToBrString(doc.period.to)}`;
}

/** Linhas de rodapé (CSV) e da aba "Sobre" (XLSX): contexto, acesso, conferência e limitações. */
function aboutLines(doc: ExportDocument): string[] {
  return [
    ...(doc.notices ?? []).map((text) => `Aviso: ${text}`),
    `Período: ${periodText(doc)} (fuso da empresa: ${doc.timeZone}).`,
    `Gerado em ${localInstant(doc.generatedAt, doc.timeZone)}; dados até ${localInstant(doc.dataAsOf, doc.timeZone)} (fuso da empresa: ${doc.timeZone}).`,
    ...(doc.partial ? ['Parcial pelo seu acesso: parte dos dados não aparece para o seu perfil.'] : []),
    ...(doc.restricted.length > 0 ? [`Sem acesso pelo seu perfil: ${restrictedNames(doc.restricted)}.`] : []),
    ...doc.reconciliation.map((line) => `Conferência — ${line.label}: relatório ${conferenceValue(line.reportCents, line.unit)}; fonte ${conferenceValue(line.sourceCents, line.unit)}; `
      + `diferença ${conferenceValue(line.differenceCents, line.unit)} (${line.source})${line.differenceCents === 0 ? '' : ' — DIVERGÊNCIA: avise o suporte'}.`),
    ...doc.limitations.map((text) => `Limitação: ${text}`),
  ];
}

/** Gera os bytes do arquivo no formato pedido, com o hash e o tamanho. */
export async function renderReportExport(format: ReportExportFormat, doc: ExportDocument): Promise<RenderedExport> {
  let body: Uint8Array;
  if (format === 'csv') {
    const text = writeCsv(doc.columns, doc.rows, { title: `${doc.title} — ${periodText(doc)}`, footer: aboutLines(doc) });
    body = new Uint8Array(Buffer.from(text, 'utf8'));
  } else if (format === 'pdf') {
    body = await writePdf(pdfInputOf(doc, { companyName: doc.companyName ?? null }));
  } else {
    body = writeXlsx([
      { name: 'Relatório', columns: doc.columns, rows: doc.rows },
      conferenceSheet(doc.reconciliation),
      { name: 'Sobre', columns: [{ key: 'item', label: 'Sobre este arquivo', kind: 'texto' }], rows: aboutLines(doc).map((item) => ({ item })) },
    ], { title: doc.title, generatedAt: doc.generatedAt });
  }
  return { body, contentType: EXPORT_CONTENT_TYPES[format], sha256: sha256Hex(body), byteSize: body.byteLength, rowCount: doc.rows.length };
}
