import { createHash } from 'node:crypto';

import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import {
  EXPORT_ASYNC_MAX_ROWS, EXPORT_DOWNLOAD_TTL_SECONDS, EXPORT_SYNC_MAX_ROWS, canonicalJson, exportObjectKey, renderReportExport,
} from '../api/src/reports/export/export-files.js';
import { ReportExportService, ReportExportServiceError } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor, ReportScope } from '../api/src/reports/engine/index.js';
import type { ExportAuditContext, ReportExportStorage, RequesterAccessResolver } from '../api/src/reports/export/export.service.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * F6-D2 (REQ-F6-014, REQ-F6-016, REQ-F6-017, REQ-F6-037, REQ-F6-054; ADR-0009 §2.8): serviço de exportação com o
 * repositório em memória, um armazenamento em memória e um relatório SINTETICO paginado (fonte por empresa). Cobre:
 * exportação na hora com trilha (hash, sem linhas), limite de 5.000 na hora, pedido assíncrono gerado pela rotina,
 * idempotência, expiração e limpeza, isolamento por empresa, pessoa anonimizada e armazenamento fora do ar.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const TENANT = 'tenant-sintetico';
const A = { tenantId: TENANT, companyId: 'empresa-a' };
const B = { tenantId: TENANT, companyId: 'empresa-b' };

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_valor', label: 'Valor SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['tabela_sintetica'], columns: ['valor_cents'] },
  formula: 'Σ valor SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'], revealedBy: [{ resource: 'sales', action: 'view' }],
  estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({ cliente: z.string().max(60).optional() });

type Linha = { id: string; cliente: string; valor: number; dia: string };

/** Fonte SINTETICA por empresa (a "tabela" que o relatório lê com o `tx` da execução). */
const FONTE = new Map<string, Linha[]>();
function semear(companyId: string, linhas: number, nome = (i: number) => `Cliente SINTETICO ${String(i).padStart(5, '0')}`) {
  FONTE.set(companyId, Array.from({ length: linhas }, (_, i) => ({
    id: `${companyId}-${String(i).padStart(6, '0')}`, cliente: nome(i), valor: 1000 + i, dia: '2026-12-10',
  })));
}

/** Páginas lidas pelo relatório (a exportação na hora acima do limite recusa já na primeira página). */
let paginasLidas = 0;
/** Avisos do período que o relatório devolve. */
let avisos: string[] = [];

const RELATORIO: LibraryReport<z.infer<typeof filtros>, Linha> = {
  key: 'sintetico_vendas', title: 'Vendas SINTETICO', module: 'crm',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'sales', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    paginasLidas += 1;
    const todas = (FONTE.get(ctx.companyId) ?? []).filter((linha) => linha.dia >= f.period.from && linha.dia <= f.period.to
      && (f.cliente === undefined || linha.cliente.includes(f.cliente)));
    const inicio = (f.page - 1) * f.pageSize;
    const total = todas.reduce((soma, linha) => soma + linha.valor, 0);
    return buildReportResult(ctx, {
      reportKey: 'sintetico_vendas', title: 'Vendas SINTETICO', period: f.period,
      columns: [
        { key: 'cliente', label: 'Cliente', kind: 'texto' }, { key: 'valor', label: 'Valor (R$)', kind: 'centavos', metricKey: 'sintetico_valor' },
        { key: 'dia', label: 'Dia', kind: 'data' },
      ],
      rows: todas.slice(inicio, inicio + f.pageSize), page: { page: f.page, pageSize: f.pageSize, total: todas.length },
      totals: { valor: total }, reconciliation: [{ label: 'Total × fonte SINTETICA', reportCents: total, sourceCents: total, differenceCents: 0, source: 'tabela_sintetica' }],
      metrics: ['sintetico_valor'], limitations: ['Dados SINTETICOS.'], notices: avisos,
    }, lookup);
  },
};

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

const escopo = (key: PresetProfileKey, company = A, actorId = `${key}-1`, access = preset(key)): ReportScope => reportScopeOf({
  ...company, actorId, access, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW,
});

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();
  fora = false;
  readonly urls: Array<{ key: string; ttlSeconds: number }> = [];
  async putObject(input: { key: string; body: Uint8Array; contentType: string }) {
    if (this.fora) throw new Error('armazenamento SINTETICO fora do ar');
    this.objects.set(input.key, { body: input.body, contentType: input.contentType });
  }
  async deleteObject(key: string) {
    if (this.fora) throw new Error('armazenamento SINTETICO fora do ar');
    this.objects.delete(key);
  }
  async createSignedDownloadUrl(input: { key: string; ttlSeconds: number }) {
    if (this.fora) throw new Error('armazenamento SINTETICO fora do ar');
    this.urls.push({ key: input.key, ttlSeconds: input.ttlSeconds });
    return `https://armazenamento.sintetico.test/${input.key}?expira=${input.ttlSeconds}`;
  }
}

/** Trilha em memória: guarda os eventos como chegariam ao `audit_trail`. */
function trilha(): { sink: AuditSink; events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  const sink: AuditSink = {
    async record(_request, event) { events.push(structuredClone(event)); },
    async recordInTransaction(_request, event) { events.push(structuredClone(event)); },
  };
  return { sink, events };
}

const executor: ReportReadExecutor = {
  async run(_input, work) {
    return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: new Date('2026-12-21T14:59:59.000Z') });
  },
};

function montar(options: { requesterAccess?: RequesterAccessResolver } = {}) {
  const clock = { now: NOW };
  const backend = new InMemoryReportExportBackend();
  const storage = new MemoriaArmazenamento();
  const { sink, events } = trilha();
  const service = new ReportExportService({ backend, storage, executor, reports: [RELATORIO], metricLookup: lookup, clock: () => clock.now });
  const audit: ExportAuditContext = { sink, request: { id: 'req-SINTETICO' } };
  const ctx = (scope: ReportScope) => ({ scope, audit });
  const requesterAccess: RequesterAccessResolver = options.requesterAccess
    ?? (async (_scope, userId) => ({ access: preset(userId.replace(/-1$/u, '') as PresetProfileKey), businessUnitIds: [] }));
  const job = (company: typeof A) => ({ scope: { ...company, timeZone: 'America/Sao_Paulo' }, now: clock.now, audit, requesterAccess });
  return { clock, backend, storage, events, service, ctx, job };
}

const sha = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const DEZEMBRO = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31' };

describe('F6-D2: exportação na hora (CSV e XLSX)', () => {
  it('CSV na hora grava reports.export.created com sha256 igual ao do arquivo e sem linhas na trilha', async () => {
    semear(A.companyId, 3);
    const { service, ctx, events, storage, backend } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    const texto = Buffer.from(out.file.body).toString('utf8');
    expect(texto.startsWith('\uFEFF')).toBe(true);
    expect(texto).toContain('Cliente SINTETICO 00002;10,02;10/12/2026\r\n');
    expect(out.file.contentType).toBe('text/csv; charset=utf-8');
    expect(out.file.fileName).toBe('relatorio-sintetico_vendas-2026-12-01-a-2026-12-31.csv');
    expect(out.export).toMatchObject({ status: 'pronto', format: 'csv', rowCount: 3, byteSize: out.file.body.byteLength, sha256: sha(out.file.body) });
    // O arquivo guardado no armazenamento é o mesmo (mesmos bytes, mesmo hash).
    const row = backend.rows.find((item) => item.id === out.export.id)!;
    expect(sha(storage.objects.get(row.storageKey!)!.body)).toBe(out.export.sha256);
    const criado = events.filter((event) => event.action === 'reports.export.created');
    expect(criado).toHaveLength(1);
    expect(criado[0]).toMatchObject({ resource: 'report_exports', recordId: out.export.id, scope: A });
    expect(criado[0]!.after).toMatchObject({
      reportKey: 'sintetico_vendas', format: 'csv', rowCount: 3, byteSize: out.file.body.byteLength, sha256: out.export.sha256,
      filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31', granularity: 'dia' }, filtersHash: row.filtersHash,
    });
    // Nunca o conteúdo: nenhum nome de cliente nem valor da linha na trilha.
    const serializado = JSON.stringify(events);
    expect(serializado).not.toContain('Cliente SINTETICO');
    expect(serializado).not.toContain('10,02');
  });

  it('a chave do objeto tem tenants/<A>/companies/<A>/reports/exports/<id>.<ext>', async () => {
    semear(A.companyId, 2);
    const { service, ctx, backend, storage } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'xlsx');
    const row = backend.rows.find((item) => item.id === out.export.id)!;
    expect(row.storageKey).toBe(`tenants/${A.tenantId}/companies/${A.companyId}/reports/exports/${out.export.id}.xlsx`);
    expect([...storage.objects.keys()]).toEqual([row.storageKey]);
    expect(() => exportObjectKey({ tenantId: 'a/../b', companyId: A.companyId, exportId: out.export.id, format: 'csv' })).toThrow();
  });

  it('XLSX na hora: planilha sem fórmula, com a conferência e o mesmo hash para o mesmo conteúdo', async () => {
    semear(A.companyId, 2, (i) => (i === 0 ? '=HYPERLINK("x")' : 'Bia SINTETICO'));
    const { service, ctx } = montar();
    const one = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'xlsx');
    const two = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'xlsx');
    expect(one.file.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(one.export.sha256).toBe(two.export.sha256);
    expect(one.export.id).not.toBe(two.export.id);
    expect(Buffer.from(one.file.body).includes(Buffer.from('<f>'))).toBe(false);
  });

  it('5.001 linhas → 422 REPORT_EXPORT_TOO_LARGE_SYNC na hora, antes de gerar arquivo; 5.000 ainda vai', async () => {
    semear(A.companyId, EXPORT_SYNC_MAX_ROWS + 1);
    const { service, ctx, storage, backend } = montar();
    paginasLidas = 0;
    const error = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ReportExportServiceError);
    expect(paginasLidas).toBe(1);
    expect(error).toMatchObject({ code: 'REPORT_EXPORT_TOO_LARGE_SYNC', statusCode: 422 });
    expect((error as Error).message).toMatch(/segundo plano/u);
    expect(storage.objects.size).toBe(0);
    expect(backend.rows).toHaveLength(0);
    semear(A.companyId, EXPORT_SYNC_MAX_ROWS);
    const ok = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    expect(ok.export.rowCount).toBe(EXPORT_SYNC_MAX_ROWS);
    expect(EXPORT_ASYNC_MAX_ROWS).toBe(50_000);
  });

  it('pessoa anonimizada sai anonimizada no CSV (o relatório lê o mesmo campo já anonimizado; nada é buscado de novo)', async () => {
    semear(A.companyId, 2, (i) => (i === 0 ? 'Titular anonimizado' : 'Ana SINTETICO'));
    const { service, ctx } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    const texto = Buffer.from(out.file.body).toString('utf8');
    expect(texto).toContain('Titular anonimizado;10,00;10/12/2026');
    expect(texto).not.toMatch(/Maria|CPF|\d{3}\.\d{3}\.\d{3}-\d{2}/u);
  });

  it('o aviso do período vai no CSV e no PDF; sem aviso, nenhum deles o menciona', async () => {
    semear(A.companyId, 2);
    const { service, ctx } = montar();
    const read = async (format: 'csv' | 'pdf') => {
      const { body } = (await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, format)).file;
      return (format === 'csv' ? Buffer.from(body).toString('utf8') : (await extractText(new Uint8Array(body), { mergePages: true })).text).replace(/\s+/gu, ' ');
    };
    const text = 'O faturamento passou a incluir R$ 100,00 em 11/2026 (1 venda).';
    avisos = [text];
    try {
      for (const format of ['csv', 'pdf'] as const) expect(await read(format), format).toContain(`Aviso: ${text}`);
    } finally {
      avisos = [];
    }
    for (const format of ['csv', 'pdf'] as const) expect(await read(format), format).not.toContain('Aviso:');
  });

  it('o arquivo traz a conferência e as limitações no rodapé (dinheiro sem ponto flutuante)', async () => {
    semear(A.companyId, 2);
    const { service, ctx } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    const texto = Buffer.from(out.file.body).toString('utf8');
    expect(texto).toContain('Conferência — Total × fonte SINTETICA: relatório R$ 20,01; fonte R$ 20,01; diferença R$ 0,00 (tabela_sintetica)');
    expect(texto).toContain('Limitação: Dados SINTETICOS.');
  });

  it('quem não vê a fonte não exporta (o mesmo 404 do relatório inexistente); sem relatórios: ver → 403', async () => {
    semear(A.companyId, 1);
    const { service, ctx } = montar();
    const semFonte = await service.exportNow(ctx(escopo('contador')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv').catch((caught: unknown) => caught);
    expect(semFonte).toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
    const inexistente = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'nao_existe' }, DEZEMBRO, 'csv').catch((caught: unknown) => caught);
    expect(inexistente).toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
    const semRelatorios = await service.exportNow(ctx(escopo('vendedor')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv').catch((caught: unknown) => caught);
    expect(semRelatorios).toMatchObject({ statusCode: 403 });
  });

  it('armazenamento fora do ar → 503 REPORT_EXPORT_STORAGE_UNAVAILABLE em português; nada gravado', async () => {
    semear(A.companyId, 2);
    const { service, ctx, storage, backend, events } = montar();
    storage.fora = true;
    const error = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv').catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'REPORT_EXPORT_STORAGE_UNAVAILABLE', statusCode: 503, expose: true });
    expect((error as Error).message).toMatch(/armazenamento/u);
    expect(backend.rows).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});

describe('F6-D2: exportação em segundo plano (pedido, rotina, idempotência)', () => {
  it('pedido → pendente com filtros resolvidos (o "mês atual" vira datas fixas) e trilha reports.export.requested; a rotina gera pronto', async () => {
    semear(A.companyId, EXPORT_SYNC_MAX_ROWS + 1);
    const { service, ctx, job, events, storage } = montar();
    const pedido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: { preset: 'mes_atual' }, format: 'csv' });
    expect(pedido.replayed).toBe(false);
    expect(pedido.export).toMatchObject({ status: 'pendente', filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21', granularity: 'dia' } });
    expect(events.map((event) => event.action)).toEqual(['reports.export.requested']);
    const rodada = await service.generatePending(job(A));
    expect(rodada).toMatchObject({ processed: 1, failed: 0 });
    const pronto = await service.get(ctx(escopo('dono')), pedido.export.id);
    expect(pronto.export).toMatchObject({ status: 'pronto', rowCount: EXPORT_SYNC_MAX_ROWS + 1 });
    expect(pronto.export.expiresAt).toBe('2026-12-28T15:00:00.000Z');
    expect(storage.objects.size).toBe(1);
    const criado = events.find((event) => event.action === 'reports.export.created')!;
    expect(criado).toMatchObject({ actorKind: 'system', recordId: pedido.export.id, scope: A });
    expect(criado.after).toMatchObject({ requestedBy: 'dono-1', sha256: pronto.export.sha256, rowCount: EXPORT_SYNC_MAX_ROWS + 1 });
    expect(JSON.stringify(events)).not.toContain('Cliente SINTETICO');
  });

  it('worker: segunda rodada não gera de novo (nada pendente)', async () => {
    semear(A.companyId, 3);
    const { service, ctx, job, storage } = montar();
    await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    expect(await service.generatePending(job(A))).toMatchObject({ processed: 1 });
    expect(await service.generatePending(job(A))).toMatchObject({ processed: 0, failed: 0 });
    expect(storage.objects.size).toBe(1);
  });

  it('mesma idempotencyKey e mesmo corpo → a mesma exportação (replayed); outro corpo → 409 REPORT_IDEMPOTENCY_CONFLICT', async () => {
    semear(A.companyId, 1);
    const { service, ctx, backend, events } = montar();
    const chave = 'chave-idempotente-SINTETICA-0001';
    const primeiro = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv', idempotencyKey: chave });
    // A ordem das chaves não muda o pedido (filtros normalizados).
    const repetido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: { to: '2026-12-31', from: '2026-12-01', preset: 'personalizado' }, format: 'csv', idempotencyKey: chave });
    expect(repetido).toMatchObject({ replayed: true, export: { id: primeiro.export.id } });
    const conflito = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'xlsx', idempotencyKey: chave }).catch((caught: unknown) => caught);
    expect(conflito).toMatchObject({ code: 'REPORT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // A chave é de quem pediu: outra pessoa com a mesma chave cria a sua.
    const outra = await service.requestExport(ctx(escopo('administrador')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv', idempotencyKey: chave });
    expect(outra.export.id).not.toBe(primeiro.export.id);
    expect(backend.rows).toHaveLength(2);
    expect(events.filter((event) => event.action === 'reports.export.requested')).toHaveLength(2);
    const curta = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv', idempotencyKey: 'curta' }).catch((caught: unknown) => caught);
    expect(curta).toMatchObject({ code: 'REPORT_EXPORT_REQUEST_INVALID', statusCode: 400 });
  });

  it('quem pediu perdeu o acesso antes da rotina → falhou: REPORT_EXPORT_SEM_ACESSO (nenhum arquivo); a trilha registra a falha', async () => {
    semear(A.companyId, 2);
    const { service, ctx, job, storage, events } = montar({ requesterAccess: async () => ({ access: preset('contador'), businessUnitIds: [] }) });
    const pedido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    expect(await service.generatePending(job(A))).toMatchObject({ processed: 0, failed: 1 });
    expect((await service.get(ctx(escopo('dono')), pedido.export.id)).export).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_SEM_ACESSO' });
    expect(storage.objects.size).toBe(0);
    expect(events.at(-1)).toMatchObject({ action: 'reports.export.failed', after: { errorCode: 'REPORT_EXPORT_SEM_ACESSO' } });
  });

  it('quem pediu saiu da empresa → falhou: REPORT_EXPORT_SEM_ACESSO', async () => {
    semear(A.companyId, 2);
    const { service, ctx, job } = montar({ requesterAccess: async () => null });
    const pedido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    await service.generatePending(job(A));
    expect((await service.get(ctx(escopo('dono')), pedido.export.id)).export).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_SEM_ACESSO' });
  });

  it('acima de 50.000 linhas → falhou: REPORT_EXPORT_TOO_LARGE (pede período menor)', async () => {
    semear(A.companyId, EXPORT_ASYNC_MAX_ROWS + 1);
    const { service, ctx, job, storage } = montar();
    const pedido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    await service.generatePending(job(A));
    expect((await service.get(ctx(escopo('dono')), pedido.export.id)).export).toMatchObject({ status: 'falhou', errorCode: 'REPORT_EXPORT_TOO_LARGE' });
    expect(storage.objects.size).toBe(0);
  });

  it('armazenamento fora do ar na rotina → o pedido continua para a próxima tentativa (não falha de vez)', async () => {
    semear(A.companyId, 2);
    const { service, ctx, job, storage, clock } = montar();
    const pedido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    storage.fora = true;
    expect(await service.generatePending(job(A))).toMatchObject({ processed: 0, failed: 1, codes: ['REPORT_EXPORT_STORAGE_UNAVAILABLE'] });
    expect((await service.get(ctx(escopo('dono')), pedido.export.id)).export.status).toBe('gerando');
    storage.fora = false;
    // Ainda dentro da janela de quem está gerando: ninguém pega de novo.
    expect(await service.generatePending(job(A))).toMatchObject({ processed: 0, failed: 0 });
    clock.now = new Date(NOW.getTime() + 16 * 60_000);
    expect(await service.generatePending(job(A))).toMatchObject({ processed: 1 });
    expect((await service.get(ctx(escopo('dono')), pedido.export.id)).export.status).toBe('pronto');
  });

  it('filtro desconhecido ou formato fora da lista → 400 no pedido (nada gravado)', async () => {
    const { service, ctx, backend } = montar();
    const filtro = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: { ...DEZEMBRO, campoEstranho: 'x' }, format: 'csv' }).catch((caught: unknown) => caught);
    expect(filtro).toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    const formato = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'ods' }).catch((caught: unknown) => caught);
    expect(formato).toMatchObject({ code: 'REPORT_EXPORT_FORMAT_INVALID', statusCode: 400 });
    expect(backend.rows).toHaveLength(0);
  });
});

describe('F6-D2: lista, download, expiração e isolamento', () => {
  it('empresa B não lista nem lê a exportação da A (404 igual ao inexistente)', async () => {
    semear(A.companyId, 2);
    const { service, ctx } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    expect((await service.list(ctx(escopo('dono', B)))).items).toEqual([]);
    const get = await service.get(ctx(escopo('dono', B)), out.export.id).catch((caught: unknown) => caught);
    expect(get).toMatchObject({ code: 'REPORT_EXPORT_NOT_FOUND', statusCode: 404 });
    const baixar = await service.download(ctx(escopo('dono', B)), out.export.id).catch((caught: unknown) => caught);
    expect(baixar).toMatchObject({ code: 'REPORT_EXPORT_NOT_FOUND', statusCode: 404 });
  });

  it('outro usuário da mesma empresa não vê nem baixa a minha (404); quem autoriza (approve) vê na lista e baixa', async () => {
    semear(A.companyId, 2);
    const { service, ctx, events } = montar();
    // Somente leitura: relatórios: ver + vendas: ver (exporta o que vê), sem autorizar.
    const minha = await service.exportNow(ctx(escopo('somente_leitura', A, 'leitura-1')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    const colega = escopo('somente_leitura', A, 'leitura-2');
    expect((await service.list(ctx(colega))).items).toEqual([]);
    expect(await service.get(ctx(colega), minha.export.id).catch((caught: unknown) => caught)).toMatchObject({ code: 'REPORT_EXPORT_NOT_FOUND', statusCode: 404 });
    expect(await service.download(ctx(colega), minha.export.id).catch((caught: unknown) => caught)).toMatchObject({ code: 'REPORT_EXPORT_NOT_FOUND', statusCode: 404 });
    // A dona vê as próprias na lista.
    expect((await service.list(ctx(escopo('somente_leitura', A, 'leitura-1')))).items.map((item) => item.id)).toEqual([minha.export.id]);
    // Dono e administrador (relatórios: autorizar) veem todas da empresa e baixam.
    expect((await service.list(ctx(escopo('administrador')))).items.map((item) => item.id)).toEqual([minha.export.id]);
    expect((await service.list(ctx(escopo('dono')))).items.map((item) => item.id)).toEqual([minha.export.id]);
    const baixado = await service.download(ctx(escopo('dono')), minha.export.id);
    expect(baixado.expiresInSeconds).toBe(EXPORT_DOWNLOAD_TTL_SECONDS);
    expect(baixado.url).toContain(`/reports/exports/${minha.export.id}.csv`);
    expect(events.filter((event) => event.action === 'reports.export.downloaded')).toHaveLength(1);
    expect(events.find((event) => event.action === 'reports.export.downloaded')).toMatchObject({
      recordId: minha.export.id, after: { requestedBy: 'leitura-1', sha256: minha.export.sha256 },
    });
  });

  it('download depois de perder o acesso ao relatório → 403 (o acesso é conferido de novo)', async () => {
    semear(A.companyId, 2);
    const { service, ctx } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    const semVendas = preset('dono');
    const rebaixado = escopo('dono', A, 'dono-1', { ...semVendas, isOwner: false, grants: semVendas.grants.filter((grant) => grant.resource !== 'sales') });
    const error = await service.download(ctx(rebaixado), out.export.id).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ statusCode: 403 });
  });

  it('expirada → 410 REPORT_EXPORT_EXPIRED; a limpeza apaga o objeto e marca expirado com trilha', async () => {
    semear(A.companyId, 2);
    const { service, ctx, clock, job, storage, events, backend } = montar();
    const out = await service.exportNow(ctx(escopo('dono')), { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, DEZEMBRO, 'csv');
    clock.now = new Date('2026-12-28T15:00:00.000Z');
    // Venceu, mas a limpeza ainda não passou: o download já recusa.
    expect(await service.download(ctx(escopo('dono')), out.export.id).catch((caught: unknown) => caught)).toMatchObject({ code: 'REPORT_EXPORT_EXPIRED', statusCode: 410 });
    expect(await service.purgeExpired(job(A))).toMatchObject({ expired: 1, failed: 0 });
    expect(storage.objects.size).toBe(0);
    expect(backend.rows[0]).toMatchObject({ status: 'expirado' });
    expect(events.at(-1)).toMatchObject({ action: 'reports.export.expired', recordId: out.export.id, actorKind: 'system' });
    expect(await service.download(ctx(escopo('dono')), out.export.id).catch((caught: unknown) => caught)).toMatchObject({ code: 'REPORT_EXPORT_EXPIRED', statusCode: 410 });
    // A limpeza de novo não faz nada.
    expect(await service.purgeExpired(job(A))).toMatchObject({ expired: 0 });
  });

  it('pedido ainda pendente → 409 REPORT_EXPORT_NOT_READY no download', async () => {
    semear(A.companyId, 2);
    const { service, ctx } = montar();
    const pedido = await service.requestExport(ctx(escopo('dono')), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    expect(await service.download(ctx(escopo('dono')), pedido.export.id).catch((caught: unknown) => caught)).toMatchObject({ code: 'REPORT_EXPORT_NOT_READY', statusCode: 409 });
  });

  it('a rotina processa a empresa A e a B ao mesmo tempo: cada arquivo só com os dados da sua empresa e no prefixo dela', async () => {
    semear(A.companyId, 3, (i) => `Cliente da A SINTETICO ${i}`);
    semear(B.companyId, 2, (i) => `Cliente da B SINTETICO ${i}`);
    const { service, ctx, job, backend, storage } = montar();
    const pedidoA = await service.requestExport(ctx(escopo('dono', A)), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    const pedidoB = await service.requestExport(ctx(escopo('dono', B)), { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: DEZEMBRO, format: 'csv' });
    await Promise.all([service.generatePending(job(A)), service.generatePending(job(B))]);
    const keyA = backend.rows.find((row) => row.id === pedidoA.export.id)!.storageKey!;
    const keyB = backend.rows.find((row) => row.id === pedidoB.export.id)!.storageKey!;
    expect(keyA.startsWith(`tenants/${TENANT}/companies/${A.companyId}/reports/exports/`)).toBe(true);
    expect(keyB.startsWith(`tenants/${TENANT}/companies/${B.companyId}/reports/exports/`)).toBe(true);
    const textoA = Buffer.from(storage.objects.get(keyA)!.body).toString('utf8');
    const textoB = Buffer.from(storage.objects.get(keyB)!.body).toString('utf8');
    expect(textoA).toContain('Cliente da A SINTETICO 2');
    expect(textoA).not.toContain('Cliente da B');
    expect(textoB).toContain('Cliente da B SINTETICO 1');
    expect(textoB).not.toContain('Cliente da A');
  });
});

describe('F6-D2: arquivos (funções puras)', () => {
  it('filtros normalizados: a ordem das chaves não muda o JSON canônico', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: 'x' } })).toBe('{"a":{"c":"x","d":[2,1]},"b":1}');
  });

  it('o mesmo documento gera os mesmos bytes (CSV, XLSX e PDF determinísticos)', async () => {
    const doc = {
      title: 'SINTETICO', reportKey: 'sintetico_vendas', period: { from: '2026-12-01', to: '2026-12-31' }, timeZone: 'America/Sao_Paulo',
      generatedAt: '2026-12-21T15:00:00.000Z', dataAsOf: '2026-12-21T14:59:59.000Z', partial: false, restricted: [],
      columns: [{ key: 'valor', label: 'Valor', kind: 'centavos' as const }], rows: [{ valor: -123456 }], reconciliation: [], limitations: [],
    };
    for (const format of ['csv', 'xlsx', 'pdf'] as const) {
      const one = await renderReportExport(format, doc);
      const two = await renderReportExport(format, doc);
      expect(one.sha256).toBe(two.sha256);
      expect(one.rowCount).toBe(1);
      expect(one.byteSize).toBe(one.body.byteLength);
    }
    expect(Buffer.from((await renderReportExport('csv', doc)).body).toString('utf8')).toContain('\r\n-1234,56\r\n');
  });
});
