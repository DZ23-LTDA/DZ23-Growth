import { inflateRawSync } from 'node:zlib';

import { PgDialect } from 'drizzle-orm/pg-core';
import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { REPORT_DATASETS, datasetByKey } from '../api/src/reports/builder/datasets/index.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { DEFAULT_BUILDER_LOOKUP, runDefinition } from '../api/src/reports/builder/run-definition.js';
import { reportScopeOf } from '../api/src/reports/engine/index.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';

import type { SQL } from 'drizzle-orm';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';

/*
 * F6-FIX-MES (J2-D23): agrupar por mês mostrava "2026-11". A linha continua com `AAAA-MM` (ordem, chave, API e IA) e a coluna
 * sai com o tipo `mes`, que a tela e os três arquivos escrevem `MM/AAAA`. Aqui a "base" é de mentira. Dados SINTETICOS.
 */
const NOW = new Date('2026-01-20T15:00:00.000Z');
const DEF = '00000000-0000-4000-8000-0000000000bb';
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
/** Na ordem em que o banco devolve (cronológica), com o mês vazio por último. */
const MONTHS = ['2025-12', '2026-01', null];

/** Todo campo de mês que os conjuntos oferecem hoje; campo novo reprova o primeiro teste até entrar aqui. */
const MONTH_DIMENSIONS = [
  ['compras_recebimentos', 'mes'], ['contratos', 'competencia'], ['movimentos_estoque', 'mes'],
  ['titulos_financeiros', 'competencia_mes'], ['titulos_financeiros', 'vencimento_mes'], ['vendas_itens', 'mes'],
] as const;

async function montar(datasetKey: string, dimension: string) {
  const dataset = datasetByKey(datasetKey)!;
  const measure = dataset.measures[0]!.key;
  const definition = {
    dataset: datasetKey, dimensions: [dimension], measures: [measure], filters: [], sort: [{ key: dimension, direction: 'asc' }],
    period: { preset: 'mes_atual' }, comparison: 'nenhuma',
  };
  const dialect = new PgDialect();
  const tx = {
    execute: async (statement: SQL) => {
      const { sql } = dialect.sqlToQuery(statement);
      if (!sql.includes('GROUP BY')) return { rows: [{ [measure]: '0' }] };
      if (sql.startsWith('SELECT pg_catalog.count')) return { rows: [{ linhas: String(MONTHS.length), [measure]: '0' }] };
      return { rows: MONTHS.map((month) => ({ [dimension]: month, [measure]: '0' })) };
    },
  } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx, dataAsOf: NOW }) };
  const scope = reportScopeOf({ tenantId: 'tenant-SINTETICO', companyId: 'empresa-SINTETICO', actorId: 'dono-1', access: DONO, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
  const definitions = new InMemoryDefinitionsRepository();
  await definitions.transaction(scope, (inner) => definitions.createDefinition(inner, scope, {
    id: DEF, ownerId: 'dono-1', name: 'Por mes SINTETICO', description: null, datasetKey, definition,
    idempotencyKey: null, requestFingerprint: null, actorId: 'dono-1', at: NOW,
  }));
  const service = new ReportExportService({
    backend: new InMemoryReportExportBackend(), executor, reports: [], clock: () => NOW, metricLookup: DEFAULT_BUILDER_LOOKUP,
    storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async (input) => input.key },
    definitions: definitionExportResolver({ repository: definitions, workspaceModuleOf: (item) => DATASET_WORKSPACE_MODULE[item.module] }),
  });
  const ctx = { scope, audit: { sink: { record: async () => undefined, recordInTransaction: async () => undefined }, request: { id: 'req-SINTETICO' } } };
  const file = async (format: 'csv' | 'xlsx' | 'pdf') => (await service.exportNow(ctx, { kind: 'personalizado', definitionId: DEF }, { preset: 'mes_atual' }, format)).file.body;
  const screen = () => runDefinition({ dataset, definition, scope, title: 'SINTETICO' }, { executor, now: () => NOW });
  return { screen, file };
}

/** A primeira aba da planilha (a do relatório). */
function sheetOf(zip: Uint8Array): string {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  let at = view.getUint32(end + 16, true);
  for (let count = view.getUint16(end + 10, true); count > 0; count -= 1) {
    const [method, size, name, extra, comment, local] = [view.getUint16(at + 10, true), view.getUint32(at + 20, true), view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)];
    if (Buffer.from(zip.subarray(at + 46, at + 46 + name)).toString('utf8') === 'xl/worksheets/sheet1.xml') {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const raw = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(raw) : Buffer.from(raw)).toString('utf8');
    }
    at += 46 + name + extra + comment;
  }
  throw new Error('planilha sem a primeira aba');
}

describe('F6-FIX-MES: mês como MM/AAAA', () => {
  it('a lista deste teste tem todo campo de mês de todos os conjuntos', () => {
    const found = REPORT_DATASETS.flatMap((dataset) => dataset.dimensions.filter((item) => item.kind === 'mes').map((item) => `${dataset.key}.${item.key}`));
    expect(found.sort()).toEqual(MONTH_DIMENSIONS.map((item) => item.join('.')).sort());
  });

  it.each(MONTH_DIMENSIONS)('%s.%s: a linha guarda AAAA-MM, a coluna diz que é mês e a ordem não muda', async (datasetKey, dimension) => {
    const result = await (await montar(datasetKey, dimension)).screen();
    expect(result.columns[0]).toMatchObject({ key: dimension, kind: 'mes' });
    expect(result.rows.map((row) => row[dimension])).toEqual(MONTHS);
  });

  it.each(MONTH_DIMENSIONS)('%s.%s: CSV, planilha e PDF escrevem 12/2025 antes de 01/2026; mês vazio continua vazio', async (datasetKey, dimension) => {
    const { file } = await montar(datasetKey, dimension);

    const csv = Buffer.from(await file('csv')).toString('utf8');
    expect(csv.split('\r\n').map((line) => line.split(';')[0]).filter((cell) => cell === '' || /^\d\d\/\d{4}$|^\d{4}-\d\d$/u.test(cell!)).slice(0, 3))
      .toEqual(['12/2025', '01/2026', '']);
    expect(csv).not.toMatch(/(?:^|;)\d{4}-\d\d(?:;|\r)/mu);

    const sheet = sheetOf(await file('xlsx'));
    expect([...sheet.matchAll(/<t[^>]*>(\d\d\/\d{4}|\d{4}-\d\d)<\/t>/gu)].map((match) => match[1])).toEqual(['12/2025', '01/2026']);
    expect(sheet).not.toContain('r="A4"');

    const pdf = (await extractText(new Uint8Array(await file('pdf')), { mergePages: true })).text;
    // só o mês solto: o cabeçalho tem datas inteiras (01/01/2026), que também contêm "01/2026".
    expect([...pdf.matchAll(/(?<![\d/])\d\d\/\d{4}(?!\d)/gu)].map((match) => match[0])).toEqual(['12/2025', '01/2026']);
    expect(pdf).not.toMatch(/(?<![\d-])\d{4}-\d\d(?![\d-])/u);
  });
});
