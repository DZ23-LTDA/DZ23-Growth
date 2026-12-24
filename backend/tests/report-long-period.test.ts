import { describe, expect, it } from 'vitest';

import { reportScopeOf, resolveBaseFilters } from '../api/src/reports/engine/index.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { createOperationalLists } from '../api/src/reports/library/operational-lists.report.js';

import type { AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { OperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import type { OperationalListsReader } from '../api/src/reports/library/operational-lists.reader.js';

/*
 * FIX-L1 (R-F6-33): "todo o período" chega à exportação como datas fixas (o servidor as devolve no resumo). Só relatório que se declara
 * `longPeriod` passa dos 366 dias; os demais continuam com o limite, e período impossível é recusado sempre.
 */
const TEN_YEARS = { preset: 'personalizado', from: '2016-12-22', to: '2026-12-21' };

describe('FIX-L1: período longo só para as listas paginadas no banco', () => {
  it('sem a marca → 422 REPORT_PERIOD_TOO_LONG; com ela → o período inteiro', () => {
    expect(() => resolveBaseFilters(TEN_YEARS, '2026-12-21')).toThrow(expect.objectContaining({ code: 'REPORT_PERIOD_TOO_LONG' }));
    expect(resolveBaseFilters(TEN_YEARS, '2026-12-21', 500, { longPeriod: true }).base.period).toEqual({ from: '2016-12-22', to: '2026-12-21' });
    expect(() => resolveBaseFilters({ ...TEN_YEARS, from: '2027-01-01' }, '2026-12-21', 500, { longPeriod: true })).toThrow(expect.objectContaining({ code: 'REPORT_PERIOD_INVALID' }));
  });

  it('na biblioteca, só estas aceitam período longo (DRE, fluxo, vendas e as demais somas seguem limitadas)', () => {
    expect(REPORTS_LIBRARY.filter((report) => report.longPeriod === true).map((report) => report.key)).toEqual([
      'movimentacoes_estoque', 'resumo_operacional', 'contas_do_periodo', 'oportunidades', 'tarefas', 'catalogo_itens', 'atendimentos', 'vendas_do_caixa',
    ]);
  });

  it('exportar "todo o período" pelo serviço da D2 gera o arquivo com as datas inteiras no título e no nome', async () => {
    const now = new Date('2026-12-21T15:00:00.000Z');
    const reader: Pick<OperationalListsReader, 'tasks'> = { tasks: async () => ({ total: 1, items: [{ id: 't1', title: 'Antiga SINTETICO', owner: 'Ana', priority: 'Alta', status: 'Pendente', dueAt: '2017-01-02' }] }) };
    const summaryReader: Pick<OperationalSummaryReader, 'tasks'> = { tasks: async () => [{ id: 't1', status: 'Pendente', priority: 'Alta', dueAt: '2017-01-02' }] };
    const reports = createOperationalLists({ reader: reader as OperationalListsReader, summaryReader: summaryReader as OperationalSummaryReader, rawReader: async () => ({ operacional_tarefas_total: 1, operacional_tarefas_abertas: 1, operacional_tarefas_concluidas: 0, operacional_tarefas_atrasadas: 1, operacional_tarefas_alta_prioridade: 1 }) }) as unknown as AnyLibraryReport[];
    const service = new ReportExportService({
      backend: new InMemoryReportExportBackend(), clock: () => now, reports,
      storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/' },
      executor: { run: async (_input, work) => work({ tx: {} as unknown as DatabaseTransaction, dataAsOf: now }) },
    });
    const sink: AuditSink = { record: async () => undefined, recordInTransaction: async () => undefined };
    const scope = reportScopeOf({ tenantId: 't', companyId: 'c', actorId: 'u', memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now,
      access: { profileId: 'p', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } });
    const out = await service.exportNow({ scope, audit: { sink, request: { id: 'req-SINTETICO' } } }, { kind: 'biblioteca', reportKey: 'tarefas' }, TEN_YEARS, 'csv');
    expect(out.file.fileName).toBe('relatorio-tarefas-2016-12-22-a-2026-12-21.csv');
    expect(Buffer.from(out.file.body).toString('utf8')).toContain('Tarefas — 22/12/2016 a 21/12/2026');
  });
});
