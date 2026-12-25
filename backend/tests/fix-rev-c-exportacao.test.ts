import { inflateRawSync } from 'node:zlib';

import { PgDialect } from 'drizzle-orm/pg-core';
import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { datasetByKey } from '../api/src/reports/builder/datasets/index.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { DEFAULT_BUILDER_LOOKUP, runDefinition } from '../api/src/reports/builder/run-definition.js';
import { buildReportResult, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { protectText } from '../api/src/reports/export/cells.js';
import { renderReportExport } from '../api/src/reports/export/export-files.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';

import type { SQL } from 'drizzle-orm';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ExportDocument, ReportExportFormat } from '../api/src/reports/export/export-files.js';

/*
 * FIX-REV-C item 1 (achado 1B-1) e item 5 (1B-6 e 1B-8).
 * O relatório personalizado exportado sai COMPLETO até 50.000 linhas ou é recusado dizendo o que fazer; nunca "pronto" pela
 * metade. Aqui a "base" é de mentira (devolve n grupos respeitando LIMIT/OFFSET do SQL compilado); no Postgres real em
 * fix-rev-c-exportacao.integration.test.ts. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T02:30:00.000Z');
const DEF = '00000000-0000-4000-8000-0000000000aa';
const SCOPE = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-SINTETICO' };
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const DEFINICAO = {
  dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'], filters: [], sort: [{ key: 'produto', direction: 'asc' }],
  period: { preset: 'mes_atual' }, comparison: 'nenhuma',
};
const cents = (index: number): number => 1_000 + (index % 7);
const totalDe = (n: number): number => Array.from({ length: n }, (_, index) => cents(index)).reduce((sum, value) => sum + value, 0);

/** n grupos: a consulta agrupada respeita LIMIT/OFFSET; o resumo soma o que a subconsulta devolveria; sem GROUP BY é o total. */
function base(n: number) {
  const reads: Array<{ limit: number; offset: number }> = [];
  const dialect = new PgDialect();
  const tx = {
    execute: async (statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement);
      const [limit, offset] = params.slice(-2) as [number, number];
      if (!sql.includes('GROUP BY')) return { rows: [{ faturamento_liquido: String(totalDe(n)) }] };
      const indexes = Array.from({ length: Math.max(0, Math.min(limit, n - offset)) }, (_, index) => offset + index);
      if (sql.startsWith('SELECT pg_catalog.count')) {
        return { rows: [{ linhas: String(indexes.length), faturamento_liquido: String(indexes.reduce((sum, index) => sum + cents(index), 0)) }] };
      }
      reads.push({ limit, offset });
      return { rows: indexes.map((index) => ({ produto: `Produto ${String(index + 1).padStart(6, '0')} SINTETICO`, faturamento_liquido: String(cents(index)) })) };
    },
  } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx, dataAsOf: new Date('2026-12-21T02:29:00.000Z') }) };
  return { executor, reads };
}

async function montar(n: number, reports: readonly AnyLibraryReport[] = []) {
  const definitions = new InMemoryDefinitionsRepository();
  const scope = reportScopeOf({ ...SCOPE, actorId: 'dono-1', access: DONO, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
  await definitions.transaction(scope, (tx) => definitions.createDefinition(tx, scope, {
    id: DEF, ownerId: 'dono-1', name: 'Vendas por produto SINTETICO', description: null, datasetKey: 'vendas_itens', definition: DEFINICAO,
    idempotencyKey: null, requestFingerprint: null, actorId: 'dono-1', at: NOW,
  }));
  const { executor, reads } = base(n);
  const objects = new Map<string, Uint8Array>();
  const audit = { sink: { record: async () => undefined, recordInTransaction: async () => undefined }, request: { id: 'req-SINTETICO' } };
  const service = new ReportExportService({
    backend: new InMemoryReportExportBackend(), executor, reports, clock: () => NOW, metricLookup: DEFAULT_BUILDER_LOOKUP,
    storage: {
      putObject: async (input) => { objects.set(input.key, input.body); },
      deleteObject: async (key) => { objects.delete(key); },
      createSignedDownloadUrl: async (input) => input.key,
    },
    definitions: definitionExportResolver({ repository: definitions, workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }),
  });
  const ctx = { scope, audit };
  const source = { kind: 'personalizado' as const, definitionId: DEF };
  const background = async (format: ReportExportFormat, from: Parameters<typeof service.requestExport>[1]['source'] = source) => {
    const requested = await service.requestExport(ctx, { source: from, query: { preset: 'mes_atual' }, format });
    const round = await service.generatePending({ scope: { ...SCOPE, timeZone: 'America/Sao_Paulo' }, now: NOW, audit, requesterAccess: async () => ({ access: DONO, businessUnitIds: [] }) });
    const body = [...objects].find(([key]) => key.includes(requested.export.id))?.[1];
    return { round, body, export: (await service.get(ctx, requested.export.id)).export };
  };
  return { service, ctx, source, reads, scope, background };
}

/** Linhas do arquivo (centavos de cada uma), lidas de volta. */
async function linhasDe(format: ReportExportFormat, body: Uint8Array): Promise<{ valores: number[]; texto: string }> {
  if (format === 'csv') {
    const texto = Buffer.from(body).toString('utf8');
    return { texto, valores: [...texto.matchAll(/^Produto \d{6} SINTETICO;(\d+),(\d\d)\r?$/gmu)].map((match) => Number(match[1]! + match[2]!)) };
  }
  if (format === 'xlsx') {
    const files = xlsxFiles(body);
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    return { texto: files.get('xl/worksheets/sheet3.xml')!, valores: [...sheet.matchAll(/Produto \d{6} SINTETICO<\/t><\/is><\/c><c [^>]*><v>(\d+)\.(\d\d)<\/v>/gu)].map((match) => Number(match[1]! + match[2]!)) };
  }
  const texto = (await extractText(new Uint8Array(body), { mergePages: true })).text.replace(/\s+/gu, ' ');
  return { texto, valores: [...texto.matchAll(/Produto \d{6} SINTETICO R\$ ?(\d+),(\d\d)/gu)].map((match) => Number(match[1]! + match[2]!)) };
}

function xlsxFiles(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  let at = view.getUint32(end + 16, true);
  const files = new Map<string, string>();
  for (let count = view.getUint16(end + 10, true); count > 0; count -= 1) {
    const [method, size, name, extra, comment, local] = [view.getUint16(at + 10, true), view.getUint32(at + 20, true), view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)];
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = zip.subarray(start, start + size);
    files.set(Buffer.from(zip.subarray(at + 46, at + 46 + name)).toString('utf8'), (method === 8 ? inflateRawSync(raw) : Buffer.from(raw)).toString('utf8'));
    at += 46 + name + extra + comment;
  }
  return files;
}

const soma = (valores: readonly number[]): number => valores.reduce((sum, value) => sum + value, 0);
const codigo = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => 'ok', (error: { code?: string; details?: unknown }) => ({ code: error.code, details: error.details }));

describe('FIX-REV-C 1B-1: relatório personalizado sai completo ou é recusado', () => {
  it.each((['csv', 'xlsx', 'pdf'] as const).flatMap((format) => [5_000, 5_001, 5_501, 50_000].map((n) => [format, n] as const)))(
    '%s em segundo plano com %i linhas: todas no arquivo e a soma igual ao total', async (format, n) => {
      const { background } = await montar(n);
      const out = await background(format);
      expect(out.export).toMatchObject({ status: 'pronto', rowCount: n, errorCode: null });
      const { valores, texto } = await linhasDe(format, out.body!);
      expect(valores).toHaveLength(n);
      expect(soma(valores)).toBe(totalDe(n));
      // A conferência do arquivo foi feita sobre todas as linhas, e o aviso de tela não vai para o arquivo completo.
      expect(texto).not.toContain('Mais de 5.000 linhas');
      expect(texto).not.toContain('DIVERGÊNCIA');
    }, 180_000);

  it.each(['csv', 'xlsx', 'pdf'] as const)('%s com 50.001 linhas: falha com o motivo e sem arquivo', async (format) => {
    const { background } = await montar(50_001);
    const out = await background(format);
    expect(out.export).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_TOO_LARGE', rowCount: null });
    expect(out.body).toBeUndefined();
  });

  it('na hora: 5.000 sai completo; 5.001 e 50.000 mandam para o segundo plano dizendo quantas linhas são, sem ler todas', async () => {
    const certo = await montar(5_000);
    const file = (await certo.service.exportNow(certo.ctx, certo.source, { preset: 'mes_atual' }, 'csv')).file;
    expect((await linhasDe('csv', file.body)).valores).toHaveLength(5_000);
    for (const n of [5_001, 50_000]) {
      const { service, ctx, source, reads } = await montar(n);
      expect(await codigo(service.exportNow(ctx, source, { preset: 'mes_atual' }, 'csv'))).toEqual({ code: 'REPORT_EXPORT_TOO_LARGE_SYNC', details: { limit: 5_000, rows: n } });
      expect(reads).toEqual([{ limit: 500, offset: 0 }]);
    }
  });

  it('50.000 linhas saem em duas leituras de linhas (a primeira página e o resto), não em cem', async () => {
    const { background, reads } = await montar(50_000);
    await background('csv');
    expect(reads).toEqual([{ limit: 500, offset: 0 }, { limit: 49_500, offset: 500 }]);
  });

  it('defesa geral: relatório que entrega menos linhas do que diz ter nunca fica pronto', async () => {
    const curto: AnyLibraryReport = {
      key: 'sintetico_curto', title: 'Curto SINTETICO', module: 'sales', access: () => ({ allowed: true }), filters: reportFiltersSchema({}),
      run: async (ctx, filters) => buildReportResult(ctx, {
        reportKey: 'sintetico_curto', title: 'Curto SINTETICO', period: filters.period, columns: [{ key: 'nome', label: 'Nome', kind: 'texto' }],
        rows: filters.page === 1 ? [{ nome: 'Linha SINTETICO' }] : [], page: { page: filters.page, pageSize: filters.pageSize, total: 900 }, totals: {}, reconciliation: [], metrics: [], limitations: [],
      }),
    };
    const { service, ctx, background } = await montar(1, [curto]);
    const source = { kind: 'biblioteca' as const, reportKey: 'sintetico_curto' };
    expect(await codigo(service.exportNow(ctx, source, { preset: 'mes_atual' }, 'csv'))).toMatchObject({ code: 'REPORT_ENGINE_CONTRACT', details: { reason: 'linhas_incompletas' } });
    const out = await background('csv', source);
    expect(out.export).toMatchObject({ status: 'falhou', rowCount: null });
    expect(out.body).toBeUndefined();
  });

  it('na tela, acima de 5.000 linhas o aviso diz que há mais e como obter todas', async () => {
    const { scope } = await montar(1);
    const result = await runDefinition({ dataset: datasetByKey('vendas_itens')!, definition: DEFINICAO, scope, title: 'SINTETICO' }, { executor: base(6_000).executor, now: () => NOW });
    expect(result.page).toEqual({ page: 1, pageSize: 50, total: 5_001 });
    expect(result.limitations.at(-1)).toMatch(/^Mais de 5\.000 linhas.*[Ee]xport.*50\.000/u);
  });
});

describe('FIX-REV-C 1B-6: texto que a planilha leria como fórmula', () => {
  it.each(['\n=1+1', '\r\n=1+1', ' =1+1', '   +1', '\u00A0-1+1', '\uFEFF=1+1', '\u200B@cmd', '\uFF1D1+1', '\uFF0B1', '\uFF0D1', '\uFF20cmd', '\uFEFF \n\uFF1D1', '\u0000=1', '\u3000=1'])('%j ganha a aspa', (text) => {
    expect(protectText(text)).toBe(`'${text}`);
  });

  it.each(['  Ana SINTETICO', '\uFEFFAna', 'Linha 1\n=2', 'A = B', 'a@b.test', '10-20', '', '   ', '12,50'])('%j fica igual', (text) => {
    expect(protectText(text)).toBe(text);
  });

  it('número negativo continua número no CSV', async () => {
    const { body } = await renderReportExport('csv', documento({ rows: [{ nome: ' =1+1', valor: -123_456 }] }));
    expect(Buffer.from(body).toString('utf8')).toContain("' =1+1;-1234,56\r\n");
  });
});

function documento(over: Partial<ExportDocument> = {}): ExportDocument {
  return {
    title: 'Documento SINTETICO', reportKey: 'personalizado', period: { from: '2026-12-01', to: '2026-12-31' }, timeZone: 'America/Manaus',
    generatedAt: '2027-01-01T03:35:10.000Z', dataAsOf: '2027-01-01T03:34:00.000Z', partial: false, restricted: [],
    columns: [{ key: 'nome', label: 'Nome', kind: 'texto' }, { key: 'valor', label: 'Valor', kind: 'centavos' }], rows: [{ nome: 'Ana SINTETICO', valor: 100 }],
    totals: {}, companyName: null, reconciliation: [], limitations: [], ...over,
  };
}

describe('FIX-REV-C 1B-8: "Gerado em" no fuso da empresa nos três formatos', () => {
  it.each(['csv', 'xlsx', 'pdf'] as const)('%s', async (format) => {
    const { body } = await renderReportExport(format, documento());
    const { texto } = await linhasDe(format, body);
    expect(texto).toContain('Gerado em 31/12/2026 23:35; dados até 31/12/2026 23:34 (fuso da empresa: America/Manaus)');
    expect(texto).not.toContain('UTC');
    expect(texto).not.toContain('2027');
    expect((await renderReportExport(format, documento())).sha256).toBe((await renderReportExport(format, documento())).sha256);
  });
});