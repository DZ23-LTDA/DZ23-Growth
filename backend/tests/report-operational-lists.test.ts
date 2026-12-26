import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { OPERATIONAL_METRICS } from '../api/src/reports/catalog/metrics/operacional.metrics.js';
import { assertLibrary, metricLookupOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { createOperationalLists } from '../api/src/reports/library/operational-lists.report.js';
import { createOperationalSummaryReport } from '../api/src/reports/library/operational-summary.report.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/raw-totals.reader.js';
import { businessDateIn } from '../shared/src/report-period.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { OperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import type { OperationalListsReader } from '../api/src/reports/library/operational-lists.reader.js';
import type { OperationalRawReader } from '../api/src/reports/reconciliation/operational-raw.reader.js';

/*
 * FIX-L1 (R-F6-33): os cartões da antiga página de Relatórios como relatórios do servidor, exportados pelo caminho da D2/E2.
 * Colunas conferidas uma a uma com `git show 7a00b7f42:src/pages/ReportsPage.tsx`. Dados SINTETICOS; hoje = 21/12/2026.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const TZ = 'America/Sao_Paulo';
const PERIOD = { preset: 'personalizado', from: '2026-11-22', to: '2026-12-21' };
const TX = { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction;

const profile = (resources: Array<string | [string, boolean]>, isOwner = false): EffectiveAccess => ({
  profileId: 'p-SINTETICO', profileName: 'Perfil SINTETICO', isOwner, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: resources.map((item) => (typeof item === 'string' ? { resource: item, actions: ['view'], ownOnly: false } : { resource: item[0], actions: ['view'], ownOnly: item[1] })) as EffectiveAccess['grants'],
});
const OWNER = profile([], true);

const calls: Array<{ method: string; query: Record<string, unknown> }> = [];
const note = (method: string, query: object) => { calls.push({ method, query: query as Record<string, unknown> }); };

const summaryReader: OperationalSummaryReader = {
  customers: async () => ({ totalCount: 5, newCount: 2 }),
  opportunities: async () => ({ openCount: 1, openValueCents: 100_000, wonCount: 2, lostCount: 1 }),
  tasks: async () => [
    { id: 't1', status: 'Pendente', priority: 'high', dueAt: '2026-12-20', ownerId: 'u-1' },
    { id: 't2', status: 'done', priority: 'Baixa', dueAt: '2026-12-22T02:30:00.000Z', ownerId: 'u-2' },
  ],
  catalogItems: async () => ({ totalCount: 3, activeCount: 2, productsCount: 1, servicesCount: 1 }),
  conversations: async () => ({ totalCount: 2, pendingCount: 1, overdueCount: 1, resolvedCount: 1 }),
  periodTitlesCount: async () => 3,
  firstActivityDate: async () => '2021-01-01',
  limitTime: async () => undefined,
  receivables: async () => ({ receivedCents: 30_000, openCents: 70_000, overdueCents: 15_000 }),
  posSales: async () => ({ totalCents: 20_000, count: 2 }),
};

const listsReader: OperationalListsReader = {
  titles: async (_tx, query, window) => {
    note('titles', query);
    return [
      { id: 'i1', direction: 'receber', partyName: 'Cliente SINTETICO', description: '=2+2 SINTETICO', amountCents: 30_000, openCents: 0, status: 'paga', overdue: false, dueDate: '2026-12-05', paidOn: '2026-12-06' },
      { id: 'i2', direction: 'receber', partyName: null, description: 'Mensalidade SINTETICO', amountCents: 15_000, openCents: 10_000, status: 'parcial', overdue: true, dueDate: '2026-11-20', paidOn: null },
      { id: 'i3', direction: 'pagar', partyName: 'Fornecedor SINTETICO', description: 'Aluguel SINTETICO', amountCents: 40_000, openCents: 40_000, status: 'aberta', overdue: false, dueDate: '2026-12-30', paidOn: null },
    ].slice(window.offset, window.offset + window.limit) as never;
  },
  titlesTotals: async () => ({ total: 3, amountCents: 85_000, paidSourceCents: 30_000, otherSourceCents: 55_000 }),
  opportunities: async (_tx, query) => { note('opportunities', query); return { total: 2, openValueCents: 100_000, items: [
    { id: 'o1', title: 'Reforma SINTETICO', contactName: 'Ana SINTETICO', valueCents: 100_000, stage: 'Proposta', pipeline: 'Funil SINTETICO', status: 'aberta' },
    { id: 'o2', title: 'Venda SINTETICO', contactName: null, valueCents: 20_050, stage: 'Fechado', pipeline: 'Funil SINTETICO', status: 'ganha' },
  ] }; },
  tasks: async (_tx, query) => { note('tasks', query); return { total: 2, items: [
    { id: 't1', title: 'Ligar SINTETICO', owner: 'Ana SINTETICO', priority: 'high', status: 'Pendente', dueAt: '2026-12-20' },
    { id: 't2', title: null, owner: undefined, priority: undefined, status: 'done', dueAt: '2026-12-22T02:30:00.000Z' },
  ] }; },
  catalog: async (_tx, query) => { note('catalog', query); return { total: 3, items: [
    { id: 'c1', sku: 'P-1', name: 'Pão SINTETICO', type: 'produto', unit: 'UN', salePriceCents: 1_234, active: true },
    { id: 'c2', sku: 'S-1', name: 'Entrega SINTETICO', type: 'servico', unit: 'UN', salePriceCents: 5_000, active: false },
    { id: 'c3', sku: 'K-1', name: 'Cesta SINTETICO', type: 'kit', unit: 'KIT', salePriceCents: 0, active: true },
  ] }; },
  conversations: async (_tx, query) => { note('conversations', query); return { total: 2, items: [
    { id: 'v1', customerName: 'Bia SINTETICO', channel: 'evolution', priority: 'urgent', status: 'pending', assignee: 'u-1', overdue: true },
    { id: 'v2', customerName: 'Caio SINTETICO', channel: 'web_chat', priority: 'low', status: 'resolved', assignee: null, overdue: false },
  ] }; },
  posSales: async (_tx, query) => { note('posSales', query); return { total: 2, totalCents: 20_000, itemsCount: 4, items: [
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', businessDate: '2026-12-07', itemsCount: 3, totalCents: 12_000, seller: 'Ana SINTETICO' },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', businessDate: '2026-12-06', itemsCount: 1, totalCents: 8_000, seller: null },
  ] }; },
  disabledModules: async () => new Set<string>(),
};

/** Fonte bruta falsa: os números que a conferência acharia por outra consulta (F6-FECHO-REQ). */
const RAW: Record<string, Record<string, number | null>> = {
  clientes: { operacional_clientes_cadastrados: 5, operacional_clientes_novos: 2 },
  crm: { operacional_oportunidades_abertas: 1, operacional_oportunidades_ganhas: 2, operacional_oportunidades_perdidas: 1, operacional_conversao_crm_bp: 6_667, operacional_funil_aberto: 100_000 },
  tarefas: { operacional_tarefas_total: 2, operacional_tarefas_abertas: 1, operacional_tarefas_concluidas: 1, operacional_tarefas_atrasadas: 1, operacional_tarefas_alta_prioridade: 1 },
  produtos: { operacional_catalogo_itens: 3, operacional_produtos_ativos: 2, operacional_catalogo_produtos: 1, operacional_catalogo_servicos: 1 },
  conversas: { operacional_conversas_total: 2, operacional_conversas_pendentes: 1, operacional_conversas_atrasadas: 1, operacional_conversas_resolvidas: 1 },
  financeiro: { operacional_recebido: 30_000, operacional_contas_a_receber_em_aberto: 70_000, operacional_contas_a_receber_vencidas: 15_000, operacional_faturas_periodo: 3 },
  caixa: { operacional_caixa_vendas: 20_000, operacional_caixa_vendas_quantidade: 2 },
};
const rawReader: OperationalRawReader = async (_tx, block, query) => { note(`raw:${block}`, query); return RAW[block]!; };

const lookup = metricLookupOf([...METRIC_CATALOG.filter((metric) => !OPERATIONAL_METRICS.some((own) => own.key === metric.key)), ...OPERATIONAL_METRICS]);
const LISTS = createOperationalLists({ reader: listsReader, summaryReader, rawReader, metricLookup: lookup });
const SUMMARY = createOperationalSummaryReport({ reader: listsReader, summaryReader, rawReader, metricLookup: lookup });
const ALL = [SUMMARY, ...LISTS] as unknown as AnyLibraryReport[];
const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx: TX, dataAsOf: NOW }) };
const scopeOf = (access: EffectiveAccess, units: string[] = []) =>
  reportScopeOf({ tenantId: 't-SINTETICO', companyId: 'empresa-a', actorId: 'u-1', access, memberBusinessUnitIds: units, timeZone: TZ, now: NOW });
const reportOf = (key: string) => ALL.find((report) => report.key === key)!;
const run = (key: string, access = OWNER, query: Record<string, unknown> = {}) => runReport(reportOf(key), scopeOf(access), { ...PERIOD, ...query }, { executor, now: () => NOW, metricLookup: lookup });

async function exportAs(key: string, format: string, access = OWNER, query: Record<string, unknown> = {}) {
  const events: AuditEvent[] = [];
  const sink: AuditSink = { record: async (_request: unknown, event: AuditEvent) => { events.push(event); }, recordInTransaction: async (_tx: unknown, _request: unknown, event: AuditEvent) => { events.push(event); } } as unknown as AuditSink;
  const service = new ReportExportService({
    backend: new InMemoryReportExportBackend(), clock: () => NOW, metricLookup: lookup, reports: ALL, executor,
    storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/' },
  });
  const out = await service.exportNow({ scope: scopeOf(access), audit: { sink, request: { id: 'req-SINTETICO' } } }, { kind: 'biblioteca', reportKey: key }, { ...PERIOD, ...query }, format);
  return { body: out.file.body, export: out.export, events };
}
const csv = async (key: string, access = OWNER, query: Record<string, unknown> = {}) => Buffer.from((await exportAs(key, 'csv', access, query)).body).toString('utf8').split('\r\n');

/** Colunas da tela antiga por arquivo (`rows` de cada `ReportCard`); a nova pode ter mais, nunca menos. */
const OLD_COLUMNS: Record<string, string[]> = {
  resumo_operacional: ['Indicador', 'Valor'],
  contas_do_periodo: ['Cliente', 'Descrição', 'Valor', 'Status', 'Vencimento'],
  oportunidades: ['Oportunidade', 'Contato', 'Valor', 'Etapa'],
  tarefas: ['Título', 'Responsável', 'Prioridade', 'Status', 'Prazo'],
  catalogo_itens: ['SKU', 'Nome', 'Unidade', 'Preço', 'Ativo'],
  atendimentos: ['Cliente', 'Canal', 'Prioridade', 'Status', 'Responsável'],
  vendas_do_caixa: ['Data', 'Itens', 'Total', 'Vendedor'],
};

describe('FIX-L1: as listas da página antiga como relatórios do servidor', () => {
  it('são 7, com chave e módulo que a biblioteca aceita', () => {
    expect(() => assertLibrary(ALL)).not.toThrow();
    expect(ALL.map((report) => report.key)).toEqual(Object.keys(OLD_COLUMNS));
    expect(ALL.map((report) => report.module)).toEqual(['finance', 'finance', 'crm', 'tasks', 'products', 'whatsapp', 'pos']);
  });

  it.each(Object.entries(OLD_COLUMNS))('%s: o CSV traz todas as colunas da tela antiga', async (key, columns) => {
    const header = (await csv(key))[1]!.split(';');
    expect(header).toEqual(expect.arrayContaining(columns));
  });

  it('contas do período: situação, vencimento, tipo e em aberto; texto que parece fórmula sai protegido', async () => {
    const lines = await csv('contas_do_periodo');
    expect(lines[1]).toBe('Cliente;Descrição;Valor;Status;Vencimento;Tipo;Em aberto;Pago em');
    expect(lines).toContain("Cliente SINTETICO;'=2+2 SINTETICO;300,00;Paga;05/12/2026;A receber;0,00;06/12/2026");
    expect(lines).toContain(';Mensalidade SINTETICO;150,00;Vencida;20/11/2026;A receber;100,00;');
    expect(lines).toContain('Fornecedor SINTETICO;Aluguel SINTETICO;400,00;Aberta;30/12/2026;A pagar;400,00;');
  });

  it('oportunidades, tarefas, catálogo, atendimentos e caixa: linha a linha, com os textos das telas', async () => {
    expect(await csv('oportunidades')).toEqual(expect.arrayContaining(['Reforma SINTETICO;Ana SINTETICO;1000,00;Proposta;Aberta;Funil SINTETICO', 'Venda SINTETICO;;200,50;Fechado;Ganha;Funil SINTETICO']));
    // Prazo com hora vale no dia da empresa: 22/12 02:30 UTC é 21/12 em Brasília.
    expect(await csv('tarefas')).toEqual(expect.arrayContaining(['Ligar SINTETICO;Ana SINTETICO;Alta;Pendente;20/12/2026;Sim', 'Tarefa sem título;Sem responsável;Média;Concluída;21/12/2026;Não']));
    expect(await csv('catalogo_itens')).toEqual(expect.arrayContaining(['P-1;Pão SINTETICO;UN;12,34;Sim;Produto', 'S-1;Entrega SINTETICO;UN;50,00;Não;Serviço', 'K-1;Cesta SINTETICO;KIT;0,00;Sim;Kit']));
    expect(await csv('atendimentos')).toEqual(expect.arrayContaining(['Bia SINTETICO;WhatsApp;Urgente;Aguardando;u-1;Sim', 'Caio SINTETICO;Chat;Baixa;Resolvida;—;Não']));
    expect(await csv('vendas_do_caixa')).toEqual(expect.arrayContaining(['07/12/2026;3;120,00;Ana SINTETICO;aaaaaaaa-0000-4000-8000-000000000001', '06/12/2026;1;80,00;;aaaaaaaa-0000-4000-8000-000000000002']));
  });

  it('os totais de cada lista são os MESMOS números do resumo operacional', async () => {
    expect((await run('contas_do_periodo')).totals).toMatchObject({ operacional_recebido: 30_000, operacional_contas_a_receber_em_aberto: 70_000, operacional_contas_a_receber_vencidas: 15_000, operacional_faturas_periodo: 3 });
    expect((await run('oportunidades')).totals).toMatchObject({ operacional_conversao_crm_bp: 6667, operacional_funil_aberto: 100_000, operacional_oportunidades_ganhas: 2 });
    expect((await run('tarefas')).totals).toEqual({ operacional_tarefas_total: 2, operacional_tarefas_abertas: 1, operacional_tarefas_concluidas: 1, operacional_tarefas_atrasadas: 1, operacional_tarefas_alta_prioridade: 1 });
    expect((await run('catalogo_itens')).totals).toEqual({ operacional_catalogo_itens: 3, operacional_produtos_ativos: 2, operacional_catalogo_produtos: 1, operacional_catalogo_servicos: 1 });
    expect((await run('atendimentos')).totals).toEqual({ operacional_conversas_total: 2, operacional_conversas_pendentes: 1, operacional_conversas_atrasadas: 1, operacional_conversas_resolvidas: 1 });
    expect((await run('vendas_do_caixa')).totals).toEqual({ totalCents: 20_000, itens: 4, operacional_caixa_vendas_quantidade: 2 });
  });

  it('conferência: contas, funil e caixa batem com a fonte', async () => {
    for (const [key, cents] of [['contas_do_periodo', 85_000], ['oportunidades', 100_000], ['vendas_do_caixa', 20_000]] as const) {
      expect((await run(key)).reconciliation, key).toEqual([expect.objectContaining({ reportCents: cents, sourceCents: cents, differenceCents: 0 })]);
    }
  });

  it('F6-FECHO-REQ: tarefas, catálogo e atendimentos trazem o bloco de conferência, um número por linha, com diferença 0 e a unidade certa', async () => {
    for (const [key, block] of [['tarefas', 'tarefas'], ['catalogo_itens', 'produtos'], ['atendimentos', 'conversas']] as const) {
      const result = await run(key);
      const values = Object.values(RAW[block]!);
      // Os indicadores e, por último, a quantidade de linhas da lista.
      expect(result.reconciliation.map((line) => [line.reportCents, line.sourceCents, line.differenceCents, line.unit]), key)
        .toEqual([...values, values[0]!].map((value) => [value, value, 0, 'quantidade']));
      expect(new Set(result.reconciliation.map((line) => line.label)).size, key).toBe(values.length + 1);
      for (const line of result.reconciliation) expect(line.source.length, line.label).toBeGreaterThan(10);
    }
  });

  it('F6-FECHO-REQ: o resumo confere CADA número mostrado; dinheiro, quantidade e percentual com a unidade própria', async () => {
    const result = await run('resumo_operacional');
    expect(result.reconciliation).toHaveLength(result.rows.length);
    expect(result.reconciliation.every((line) => line.differenceCents === 0)).toBe(true);
    const line = (label: string) => result.reconciliation.find((item) => item.label === label);
    expect(line('Financeiro: Recebido no período')).toMatchObject({ reportCents: 30_000, sourceCents: 30_000 });
    expect(line('Financeiro: Recebido no período')).not.toHaveProperty('unit');
    expect(line('Funil de vendas: Conversão do funil no período')).toMatchObject({ reportCents: 6_667, unit: 'pontos_base' });
    expect(line('Clientes: Clientes cadastrados')).toMatchObject({ reportCents: 5, unit: 'quantidade' });
  });

  it('F6-FECHO-REQ: um número errado no relatório aparece como diferença, com o valor da fonte ao lado', async () => {
    const wrong = { ...summaryReader, catalogItems: async () => ({ totalCount: 4, activeCount: 2, productsCount: 1, servicesCount: 1 }) };
    const report = createOperationalLists({ reader: listsReader, summaryReader: wrong, rawReader, metricLookup: lookup })[3];
    const result = await runReport(report, scopeOf(OWNER), PERIOD, { executor, now: () => NOW, metricLookup: lookup });
    expect(result.reconciliation.filter((line) => line.differenceCents !== 0)).toEqual([expect.objectContaining({ label: 'Itens no catálogo', reportCents: 4, sourceCents: 3, differenceCents: 1 })]);
  });

  it('F6-FECHO-REQ: a fonte é lida com o recorte de quem vê, uma vez por execução, e só das áreas mostradas', async () => {
    calls.length = 0;
    await run('tarefas', profile([['tasks', true]]));
    expect(calls.filter((call) => call.method === 'raw:tarefas').map((call) => call.query)).toEqual([expect.objectContaining({
      tenantId: 't-SINTETICO', companyId: 'empresa-a', ownerId: 'u-1', today: '2026-12-21', timeZone: TZ, from: '2026-11-22', to: '2026-12-21', now: NOW.toISOString(), businessUnitIds: [],
    })]);
    calls.length = 0;
    const seller = await run('resumo_operacional', profile(['sales']));
    expect(calls.filter((call) => call.method.startsWith('raw:')).map((call) => call.method)).toEqual(['raw:crm']);
    expect(seller.reconciliation.map((line) => line.label).every((label) => label.startsWith('Funil de vendas: '))).toBe(true);
  });

  it('F6-FECHO-REQ: no arquivo, quantidade sai como quantidade (nunca R$) no CSV, no PDF e na aba Conferência do XLSX', async () => {
    const text = (await csv('tarefas')).join('\n');
    expect(text).toContain('Conferência — Total de tarefas: relatório 2; fonte 2; diferença 0 (');
    expect(text).not.toMatch(/Conferência — [^\n]*R\$/u);
    const summaryText = (await csv('resumo_operacional')).join('\n');
    expect(summaryText).toContain('Conferência — Financeiro: Recebido no período: relatório R$ 300,00; fonte R$ 300,00; diferença R$ 0,00 (');
    expect(summaryText).toContain('Conferência — Funil de vendas: Conversão do funil no período: relatório 66,67 %; fonte 66,67 %; diferença 0,00 % (');
    const pdf = (await extractText(new Uint8Array((await exportAs('tarefas', 'pdf')).body), { mergePages: true })).text.replace(/\s+/gu, ' ');
    expect(pdf).toContain('Conferência: diferença 0 (relatório 2; fonte 2)');
    const summaryPdf = (await extractText(new Uint8Array((await exportAs('resumo_operacional', 'pdf')).body), { mergePages: true })).text.replace(/\s+/gu, ' ');
    expect(summaryPdf).toContain('Conferência: diferença 0,00 % (relatório 66,67 %; fonte 66,67 %)');
    expect(summaryPdf).not.toMatch(/\d%/u);
    const sheet = Buffer.from((await exportAs('tarefas', 'xlsx')).body).toString('latin1');
    expect(sheet.startsWith('PK')).toBe(true);
  });

  it('FIX-W10: o rótulo dos itens ativos diz que inclui kits, igual no catálogo, na conferência e no arquivo', async () => {
    const label = 'Itens ativos (produtos, serviços e kits)';
    expect(lookup('operacional_produtos_ativos')?.label).toBe(label);
    expect((await run('catalogo_itens')).reconciliation.map((line) => line.label)).toContain(label);
    expect(REPORT_CHECKS.find((check) => check.reportKey === 'catalogo_itens')!.variants[0]!.totals.find((total) => total.total === 'operacional_produtos_ativos')!.label).toBe(label);
    expect(await csv('resumo_operacional')).toContain(`Produtos e serviços;${label};2;;2;`);
  });

  it('visão consolidada: cada indicador da tela com o texto que ela mostra e o número na coluna do tipo', async () => {
    const lines = await csv('resumo_operacional');
    expect(lines[1]).toBe('Área;Indicador;Valor;Valor (R$);Quantidade;Percentual');
    expect(lines).toEqual(expect.arrayContaining([
      'Financeiro;Recebido no período;R$ 300,00;300,00;;', 'Financeiro;Faturas no período;3;;3;', 'Funil de vendas;Conversão do funil no período;66,67 %;;;66,67',
      'Tarefas;Tarefas de alta prioridade;1;;1;', 'Atendimentos;Atendimentos com SLA estourado;1;;1;', 'Caixa (PDV);Vendas do caixa no período;R$ 200,00;200,00;;',
    ]));
  });

  it('visão consolidada: `blocos` leva só as áreas da tela, módulo desligado some e fonte sem acesso não vira zero', async () => {
    const chosen = await run('resumo_operacional', OWNER, { blocos: 'financeiro,tarefas' });
    expect([...new Set(chosen.rows.map((row) => (row as { area: string }).area))]).toEqual(['Financeiro', 'Tarefas']);
    const noPos = createOperationalSummaryReport({ reader: { ...listsReader, disabledModules: async () => new Set(['pos']) }, summaryReader, rawReader, metricLookup: lookup });
    const result = await runReport(noPos as unknown as AnyLibraryReport, scopeOf(OWNER), PERIOD, { executor, now: () => NOW, metricLookup: lookup });
    expect(result.rows.some((row) => (row as { area: string }).area === 'Caixa (PDV)')).toBe(false);
    const seller = await run('resumo_operacional', profile(['sales']));
    expect([...new Set(seller.rows.map((row) => (row as { area: string }).area))]).toEqual(['Funil de vendas']);
    expect(seller.restricted).toContain('financeiro');
    await expect(run('resumo_operacional', OWNER, { blocos: 'financeiro,inventado' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
  });

  it.each(Object.keys(OLD_COLUMNS))('%s: PDF para imprimir abre com título, linhas e sem célula em branco no lugar de dado', async (key) => {
    const out = await exportAs(key, 'pdf');
    expect(Buffer.from(out.body).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = (await extractText(new Uint8Array(out.body), { mergePages: true })).text.replace(/\s+/gu, ' ');
    expect(text).toContain('Página 1 de');
    for (const column of OLD_COLUMNS[key]!) expect(text, column).toContain(column);
  });

  it('acesso: o de cada fonte. Sem a fonte → 404 na exportação; sem "relatórios: ver" → 403', async () => {
    const needs: Record<string, string> = { oportunidades: 'sales', tarefas: 'tasks', catalogo_itens: 'products', atendimentos: 'inbox', vendas_do_caixa: 'pos', contas_do_periodo: 'finance_payables' };
    for (const [key, resource] of Object.entries(needs)) {
      const others = Object.values(needs).filter((item) => item !== resource && !(resource === 'finance_payables' && item.startsWith('finance')));
      expect(reportOf(key).access('u-1', profile(others)).allowed, key).toBe(false);
      expect(reportOf(key).access('u-1', profile([resource])).allowed, key).toBe(true);
      await expect(exportAs(key, 'csv', profile(['reports', ...others])), key).rejects.toMatchObject({ code: 'REPORT_NOT_FOUND' });
      await expect(exportAs(key, 'csv', profile([resource])), key).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
    }
    expect(reportOf('resumo_operacional').access('u-1', profile(['reports', 'inventory'])).allowed).toBe(false);
  });

  it('"só os seus" vai ao leitor como dono e o resultado sai parcial; membro sem unidade lê o caixa com a lista vazia', async () => {
    const own = profile([['sales', true], ['tasks', true], ['products', true], ['inbox', true], ['pos', true]]);
    for (const [key, method] of [['oportunidades', 'opportunities'], ['tarefas', 'tasks'], ['catalogo_itens', 'catalog'], ['atendimentos', 'conversations'], ['vendas_do_caixa', 'posSales']] as const) {
      calls.length = 0;
      const result = await run(key, own);
      expect(calls.find((call) => call.method === method)?.query.ownerId, key).toBe('u-1');
      expect(result.partial, key).toBe(true);
    }
    expect(calls.find((call) => call.method === 'posSales')?.query.businessUnitIds).toEqual([]);
  });

  it('contas: quem só vê a pagar recebe a lista dele, sem número de contas a receber (vazio, nunca zero)', async () => {
    calls.length = 0;
    const result = await run('contas_do_periodo', profile(['finance_payables']));
    expect(calls[0]!.query.views).toMatchObject({ receber: null, pagar: { costCenterIds: 'all' } });
    expect(result.totals).toMatchObject({ operacional_recebido: null, operacional_faturas_periodo: 3 });
    expect(result.restricted).toContain('operacional_recebido');
    expect(result.limitations.join(' ')).toContain('Sem acesso às contas a receber');
  });

  it('a trilha guarda filtros e hash, nunca o conteúdo; a página não muda os totais', async () => {
    const page = await run('contas_do_periodo', OWNER, { page: '2', pageSize: '2' });
    expect(page.rows).toHaveLength(1);
    expect(page.page).toEqual({ page: 2, pageSize: 2, total: 3, nextCursor: null });
    expect(page.totals.operacional_recebido).toBe(30_000);
    const out = await exportAs('tarefas', 'csv');
    expect(out.export).toMatchObject({ reportKey: 'tarefas', rowCount: 2, status: 'pronto' });
    expect(JSON.stringify(out.export)).not.toContain('Ligar SINTETICO');
    expect(out.events).toHaveLength(1);
    expect(out.events[0]!.after).toMatchObject({ reportKey: 'tarefas', sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(JSON.stringify(out.events)).not.toContain('Ligar SINTETICO');
    expect(businessDateIn(NOW, TZ)).toBe('2026-12-21');
  });
});
