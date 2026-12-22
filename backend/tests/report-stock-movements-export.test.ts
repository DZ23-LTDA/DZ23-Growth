import { inflateRawSync } from 'node:zlib';

import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { STOCK_MOVEMENTS_METRICS } from '../api/src/reports/catalog/metrics/movimentacoes-estoque.metrics.js';
import { metricLookupOf, reportScopeOf } from '../api/src/reports/engine/index.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { createStockMovementsReport } from '../api/src/reports/library/stock-movements.report.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { StockMovementFact, StockMovementsReader } from '../api/src/reports/library/stock-movements.reader.js';

/*
 * F6-C7 (R-F6-22; FIX-O13B, T-O12-03 refeita no servidor): exportação de "Movimentações de estoque" pelo serviço da D2, nos
 * três formatos. A linha em contagem cega sai "Oculto (contagem cega)" na quantidade, a outra sai com o número, e o número
 * oculto não aparece em lugar nenhum do arquivo. Precisa das junções da C7 e do formato PDF (junção da E2). SINTETICO.
 */
const HIDDEN = 'Oculto (contagem cega)';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const LOCATION = '20000000-0000-4000-8000-0000000000e5';
const P = '10000000-0000-4000-8000-0000000000e1';
const Q = '10000000-0000-4000-8000-0000000000e2';
const access = (actions: Array<'view' | 'approve'>): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: [{ resource: 'inventory', actions, ownOnly: false }, { resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'purchases', actions: ['view'], ownOnly: false }],
});

const FACTS: StockMovementFact[] = [
  { id: 'm2', productId: Q, locationId: LOCATION, kind: 'sale_output', qtyMilli: -2_000, valueCents: -300, reason: 'Venda SINTETICO', createdAt: new Date('2026-12-10T12:00:00.000Z') },
  { id: 'm1', productId: P, locationId: LOCATION, kind: 'entry', qtyMilli: 87_654, valueCents: 43_219, reason: 'Contagem SINTETICO', createdAt: new Date('2026-12-09T12:00:00.000Z') },
];
const reader: StockMovementsReader = {
  locations: async () => [{ id: LOCATION, code: 'PRINCIPAL', name: 'Depósito SINTETICO', businessUnitId: null }],
  labels: async () => ({ products: new Map([[P, 'Farinha SINTETICO'], [Q, 'Açúcar SINTETICO']]), lots: new Map() }),
  ledgerValue: async () => 0,
  companyValueAt: async () => 42_919,
  blindCounts: async () => [{ locationId: LOCATION, productIds: [P] }],
  summary: async (_tx, query) => ({ total: 2, inbound: 1, outbound: 1, adjustments: 0, legacy: 0, hidden: query.hiddenProductIds.length === 0 ? 0 : 1, inQtyMilli: 87_654, outQtyMilli: 2_000, valueCents: 42_919 }),
  page: async (_tx, _query, window) => FACTS.slice(window.offset, window.offset + window.limit),
};

async function exportAs(format: string, actions: Array<'view' | 'approve'> = ['view']): Promise<Uint8Array> {
  const lookup = metricLookupOf([...METRIC_CATALOG, ...STOCK_MOVEMENTS_METRICS]);
  const sink: AuditSink = { record: async () => undefined, recordInTransaction: async () => undefined };
  const service = new ReportExportService({
    backend: new InMemoryReportExportBackend(), clock: () => NOW, metricLookup: lookup,
    reports: [createStockMovementsReport({ reader, metricLookup: lookup }) as unknown as AnyLibraryReport],
    storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/' },
    executor: { run: async (_input, work) => work({ tx: {} as unknown as DatabaseTransaction, dataAsOf: NOW }) },
  });
  const scope = reportScopeOf({ tenantId: 't-c7', companyId: 'empresa-a', actorId: 'u-c7', access: access(actions), memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
  const out = await service.exportNow({ scope, audit: { sink, request: { id: 'req-SINTETICO' } } }, { kind: 'biblioteca', reportKey: 'movimentacoes_estoque' },
    { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' }, format);
  return out.file.body;
}

/** O texto de todas as partes do XLSX (cabeçalho local do ZIP: 30 bytes, nome, extra e o conteúdo comprimido). */
function xlsxText(body: Uint8Array): string {
  const zip = Buffer.from(body);
  const parts: string[] = [];
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
    const size = zip.readUInt32LE(at + 18);
    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    const raw = zip.subarray(start, start + size);
    parts.push((zip.readUInt16LE(at + 8) === 8 ? inflateRawSync(raw) : raw).toString('utf8'));
    at = start + size;
  }
  return parts.join('\n');
}

const textOf: Record<string, (body: Uint8Array) => Promise<string>> = {
  csv: async (body) => Buffer.from(body).toString('utf8'),
  xlsx: async (body) => xlsxText(body),
  pdf: async (body) => (await extractText(new Uint8Array(body), { mergePages: true })).text.replace(/\s+/gu, ' '),
};

describe('F6-C7: exportação das movimentações com contagem cega', () => {
  it('CSV: a coluna da quantidade da linha oculta sai com o texto, não vazia; a outra sai com o número', async () => {
    const lines = (await textOf.csv!(await exportAs('csv'))).split('\r\n');
    expect(lines).toContain('Data;Produto;Tipo;Depósito;Quantidade;Valor (custo);Motivo');
    expect(lines).toContain('10/12/2026;Açúcar SINTETICO;Saída;PRINCIPAL — Depósito SINTETICO;2,000;-3,00;Venda SINTETICO');
    expect(lines).toContain(`09/12/2026;Farinha SINTETICO;Entrada;PRINCIPAL — Depósito SINTETICO;${HIDDEN};${HIDDEN};Contagem SINTETICO`);
  });

  it.each(['csv', 'xlsx', 'pdf'])('%s: o arquivo diz "Oculto (contagem cega)" e não leva o número oculto nem as somas que o dariam', async (format) => {
    const text = await textOf[format]!(await exportAs(format));
    expect(text).toContain(HIDDEN);
    expect(text).toContain('Contagem cega em andamento');
    for (const number of ['87,654', '87.654', '85,654', '85.654', '432,19', '432.19', '429,19', '429.19']) expect(text, number).not.toContain(number);
  });

  it.each([['csv', '87,654'], ['xlsx', '87.654'], ['pdf', '87,654']])('%s: quem aprova inventário recebe o número', async (format, number) => {
    const text = await textOf[format]!(await exportAs(format, ['view', 'approve']));
    expect(text).toContain(number);
    expect(text).not.toContain(HIDDEN);
  });
});