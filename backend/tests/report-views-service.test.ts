import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { ReportBuilderServiceError, ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { buildReportResult, metricLookupOf, nextCursorOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { InMemoryViewsRepository, ReportViewsService } from '../api/src/reports/views/index.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { AuditEvent } from '../api/src/audit-trail/audit-trail.service.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportActor } from '../api/src/reports/builder/definitions.service.js';
import type { AnyLibraryReport, ReportReadExecutor, ReportScope } from '../api/src/reports/engine/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * F6-D1 (REQ-F6-013, REQ-F6-036; ADR-0009 §2.6 decisão 3): visões salvas — filtros e comparação de um relatório da
 * biblioteca ou de uma definição, privadas ou da empresa, SEMPRE executadas com o acesso de quem abre (compartilhar só
 * compartilha a configuração, nunca a permissão). Repositório em memória; dados SINTETICOS.
 */

const NOW = new Date('2026-12-21T15:00:00.000Z');
const A = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-A-SINTETICO' };
const B = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-B-SINTETICO' };

function preset(key: keyof typeof PRESET_PROFILES): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const custom = (grants: EffectiveAccess['grants']): EffectiveAccess => ({ profileId: 'custom', profileName: 'Perfil SINTETICO', isOwner: false, grants,
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const scopeOf = (actorId: string, access: EffectiveAccess, company = A): ReportScope =>
  reportScopeOf({ ...company, actorId, access, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });

const DONO = scopeOf('u-dono', preset('dono'));
const ADMIN = scopeOf('u-admin', preset('administrador'));
const FIN = scopeOf('u-fin', preset('financeiro'));
const LEITURA = scopeOf('u-leitura', preset('somente_leitura'));
/** Vendedora com relatórios: ver (perfil personalizado: o preset de vendedor não tem relatórios) e vendas "só os seus". */
const ANA = scopeOf('u-ana', custom([{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view'], ownOnly: true }]));
const DONO_B = scopeOf('u-dono', preset('dono'), B);

/** Relatório de teste da biblioteca: soma "vendas" — 62000 para quem vê tudo, 50000 para quem é "só os seus" (a Ana). */
const metric: MetricDefinition = {
  key: 'sintetico_vendas', label: 'Vendas SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['sales_documents'], columns: ['total'] },
  formula: 'Σ vendas SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Dados SINTETICOS.'], revealedBy: [{ resource: 'sales', action: 'view' }],
  estimate: false, domain: 'teste',
};
const lookup = metricLookupOf([metric]);
const filtros = reportFiltersSchema({ canal: z.enum(['todos', 'vendas', 'pdv']).default('todos') });
const runs: Array<{ actorId: string; filters: z.infer<typeof filtros> }> = [];
const VENDAS: LibraryReport<z.infer<typeof filtros>, { canal: string }> = {
  key: 'vendas', title: 'Vendas SINTETICO', module: 'crm',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'sales', action: 'view' }),
  filters: filtros,
  keyset: ['texto'],
  async run(ctx, f) {
    runs.push({ actorId: ctx.actorId, filters: f });
    const own = !ctx.access.isOwner && ctx.access.grants.filter((grant) => grant.resource === 'sales').every((grant) => grant.ownOnly);
    const total = f.period.from >= '2026-12-01' ? (own ? 50_000 : 62_000) : 40_000;
    return buildReportResult(ctx, {
      reportKey: 'vendas', title: 'Vendas SINTETICO', period: f.period, columns: [{ key: 'canal', label: 'Canal', kind: 'texto' }], rows: [{ canal: f.canal }],
      page: { page: f.page, pageSize: f.pageSize, total: 1, nextCursor: f.cursor ? null : nextCursorOf(ctx, 'vendas', ['texto'], f, ['ultima linha']) }, totals: { faturamentoCents: total }, reconciliation: [], metrics: ['sintetico_vendas'], partial: own,
    }, lookup);
  },
};
const LIBRARY: AnyLibraryReport[] = [VENDAS as unknown as AnyLibraryReport];

function fixture(options: { moduleOff?: boolean } = {}) {
  runs.length = 0;
  const definitionsRepository = new InMemoryDefinitionsRepository();
  const repository = new InMemoryViewsRepository();
  const events: AuditEvent[] = [];
  let ids = 0;
  const newId = () => `00000000-0000-4000-8000-${String(ids += 1).padStart(12, '0')}`;
  const tx = { execute: async () => ({ rows: [] }) } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx, dataAsOf: NOW }) };
  const definitions = new ReportDefinitionsService({ repository: definitionsRepository, now: () => NOW, newId, run: { executor } });
  const service = new ReportViewsService({
    repository, definitions, now: () => NOW, newId,
    library: { reports: LIBRARY, moduleEnabled: async () => options.moduleOff !== true },
    run: { executor, metricLookup: lookup },
  });
  const actor = (scope: ReportScope): ReportActor => ({ scope, audit: async (event) => { events.push(event); } });
  return { service, definitions, repository, events, actor };
}

async function failure(run: () => Promise<unknown>): Promise<{ code: string; statusCode: number }> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ReportBuilderServiceError) return error;
    const shaped = error as { code?: string; statusCode?: number };
    if (typeof shaped?.code === 'string' && typeof shaped.statusCode === 'number') return { code: shaped.code, statusCode: shaped.statusCode };
    throw error;
  }
  throw new Error('deveria ter sido recusado (SINTETICO)');
}

describe('F6-D1: visão salva da biblioteca', () => {
  it('somente leitura salva visão PRIVADA (relatórios: ver); grava trilha reports.view.created; filtros validados pelo relatório', async () => {
    const { service, events, actor } = fixture();
    const created = await service.create(actor(LEITURA), { name: 'Vendas do mês SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' },
      filters: { preset: 'mes_atual', canal: 'vendas' }, comparison: 'periodo_anterior' });
    expect(created).toMatchObject({ replayed: false, view: { name: 'Vendas do mês SINTETICO', visibility: 'privada', version: 1, comparison: 'periodo_anterior', ownerId: 'u-leitura' } });
    expect(events.map((event) => event.action)).toEqual(['reports.view.created']);
    expect(await failure(() => service.create(actor(LEITURA), { name: 'X SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { canal: 'lixo' } })))
      .toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    expect(await failure(() => service.create(actor(LEITURA), { name: 'X SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { comparison: 'ano_anterior' } })))
      .toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400 });
    expect(await failure(() => service.create(actor(LEITURA), { name: 'X SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { preset: 'personalizado', from: '2026-12-21', to: '2026-12-01' } })))
      .toMatchObject({ code: 'REPORT_PERIOD_INVALID', statusCode: 422 });
  });

  it('relatório que a pessoa não abre, desconhecido ou de módulo desligado → o mesmo 404 REPORT_NOT_FOUND', async () => {
    const { service, actor } = fixture();
    expect(await failure(() => service.create(actor(FIN), { name: 'X SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} })))
      .toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
    expect(await failure(() => service.create(actor(DONO), { name: 'X SINTETICO', target: { kind: 'biblioteca', reportKey: 'nao_existe' }, filters: {} })))
      .toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
    const off = fixture({ moduleOff: true });
    expect(await failure(() => off.service.create(off.actor(DONO), { name: 'X SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} })))
      .toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
  });

  it('visão compartilhada pelo dono, aberta pela vendedora Ana, mostra só 50000 (roda com o acesso de quem abre)', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(DONO), { name: 'Vendas da equipe SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { preset: 'mes_atual' } });
    const preview = await service.sharePreview(DONO, created.view.id);
    await service.share(actor(DONO), created.view.id, { previewHash: preview.previewHash });
    const doDono = await service.run(DONO, created.view.id, {});
    expect(doDono.report.totals.faturamentoCents).toBe(62_000);
    const daAna = await service.run(ANA, created.view.id, {});
    expect(daAna.report.totals.faturamentoCents).toBe(50_000);
    expect(daAna.report.partial).toBe(true);
    expect(runs.map((run) => run.actorId)).toEqual(['u-dono', 'u-ana']);
  });

  it('F6-FECHO-REQ: a visão continua a lista pelo cursor (REQ-F6-031); cursor de outra visão com outro filtro → 400; ele nunca fica gravado na visão', async () => {
    const { service, actor } = fixture();
    const create = (filters: Record<string, unknown>) => service.create(actor(DONO), { name: 'Lista SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters });
    const one = (await create({ preset: 'mes_atual' })).view.id;
    const other = (await create({ preset: 'mes_atual', canal: 'pdv' })).view.id;
    const cursor = (await service.run(DONO, one, {})).report.page!.nextCursor!;
    const second = await service.run(DONO, one, { page: '2', cursor });
    expect(second.report.page).toMatchObject({ page: 2, nextCursor: null });
    expect(runs.map((run) => run.filters.cursor)).toEqual([undefined, ['ultima linha']]);
    expect(await failure(() => service.run(DONO, other, { cursor }))).toMatchObject({ code: 'REPORT_CURSOR_INVALID', statusCode: 400 });
    expect(await failure(() => service.run(DONO, one, { cursor: 'lixo' }))).toMatchObject({ code: 'REPORT_CURSOR_INVALID', statusCode: 400 });
    expect(await failure(() => service.run(DONO, one, { canal: 'pdv' }))).toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    expect(await failure(() => create({ preset: 'mes_atual', cursor }))).toMatchObject({ statusCode: 400 });
  });

  it('a comparação da visão vale na execução (dez 62000 × nov 40000)', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(DONO), { name: 'Comparada SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { preset: 'mes_atual' },
      comparison: 'periodo_anterior' });
    const { report } = await service.run(DONO, created.view.id, {});
    expect(report.totalsComparison?.faturamentoCents).toEqual({ currentCents: 62_000, previousCents: 40_000, deltaCents: 22_000, percentBp: 5500 });
  });

  it('visão privada de outra pessoa ou de outra empresa → 404 REPORT_VIEW_NOT_FOUND; quem não abre o relatório da visão compartilhada → 404 REPORT_NOT_FOUND', async () => {
    const { service, actor } = fixture();
    const privada = await service.create(actor(DONO), { name: 'Privada SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} });
    expect(await failure(() => service.run(ANA, privada.view.id, {}))).toMatchObject({ code: 'REPORT_VIEW_NOT_FOUND', statusCode: 404 });
    expect(await failure(() => service.run(DONO_B, privada.view.id, {}))).toMatchObject({ code: 'REPORT_VIEW_NOT_FOUND', statusCode: 404 });
    await service.share(actor(DONO), privada.view.id, { previewHash: (await service.sharePreview(DONO, privada.view.id)).previewHash });
    // o financeiro vê a visão (é da empresa) mas não abre vendas: o mesmo 404 da biblioteca
    expect(await failure(() => service.run(FIN, privada.view.id, {}))).toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
  });
});

describe('F6-D1: visão de relatório personalizado', () => {
  const TITULOS = { dataset: 'titulos_financeiros', measures: ['valor_parcelas'], period: { preset: 'mes_atual' } };

  it('só sobre definição que a pessoa abre; período da visão substitui o da definição (validado); compartilhar exige a definição já da empresa', async () => {
    const { service, definitions, actor } = fixture();
    const def = await definitions.create(actor(DONO), { name: 'Parcelas SINTETICO', definition: TITULOS });
    const outra = await definitions.create(actor(FIN), { name: 'Do financeiro SINTETICO', definition: TITULOS });
    // a definição privada do financeiro não existe para quem só tem relatórios: ver (o dono e o administrador abrem qualquer uma)
    expect(await failure(() => service.create(actor(LEITURA), { name: 'X SINTETICO', target: { kind: 'personalizado', definitionId: outra.definition.id }, filters: {} })))
      .toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND', statusCode: 404 });
    expect(await failure(() => service.create(actor(DONO), { name: 'X SINTETICO', target: { kind: 'personalizado', definitionId: def.definition.id }, filters: { canal: 'x' } })))
      .toMatchObject({ code: 'REPORT_REQUEST_INVALID', statusCode: 400 });
    const view = await service.create(actor(DONO), { name: 'Parcelas de nov SINTETICO', target: { kind: 'personalizado', definitionId: def.definition.id },
      filters: { period: { from: '2026-11-01', to: '2026-11-30' } } });
    expect(view.view.target).toEqual({ kind: 'personalizado', definitionId: def.definition.id });
    const { report } = await service.run(DONO, view.view.id, {});
    expect(report.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(await failure(() => service.sharePreview(DONO, view.view.id))).toMatchObject({ code: 'REPORT_VIEW_DEFINITION_PRIVATE', statusCode: 409 });
    await definitions.share(actor(DONO), def.definition.id, { previewHash: (await definitions.sharePreview(DONO, def.definition.id)).previewHash });
    const preview = await service.sharePreview(DONO, view.view.id);
    expect((await service.share(actor(DONO), view.view.id, { previewHash: preview.previewHash })).view.visibility).toBe('empresa');
  });
});

describe('F6-D1: idempotência, edição, arquivar e compartilhar', () => {
  it('mesma idempotencyKey e mesmo corpo → replayed; outro corpo → 409', async () => {
    const { service, repository, actor } = fixture();
    const body = { name: 'Vendas SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { canal: 'pdv' }, idempotencyKey: 'chave-visao-SINTETICO-01' };
    const first = await service.create(actor(DONO), body);
    expect((await service.create(actor(DONO), body))).toMatchObject({ replayed: true, view: { id: first.view.id } });
    expect(repository.count(A)).toBe(1);
    expect(await failure(() => service.create(actor(DONO), { ...body, filters: { canal: 'vendas' } }))).toMatchObject({ code: 'REPORT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
  });

  it('PATCH com expectedVersion velho → 409 REPORT_CONCURRENT_UPDATE; editar a compartilhada volta para privada', async () => {
    const { service, events, actor } = fixture();
    const created = await service.create(actor(DONO), { name: 'Vendas SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} });
    await service.share(actor(DONO), created.view.id, { previewHash: (await service.sharePreview(DONO, created.view.id)).previewHash });
    const edited = await service.edit(actor(DONO), created.view.id, { expectedVersion: 1, filters: { canal: 'pdv' }, comparison: 'ano_anterior' });
    expect(edited.view).toMatchObject({ version: 2, visibility: 'privada', filters: { canal: 'pdv' }, comparison: 'ano_anterior' });
    expect(await failure(() => service.edit(actor(DONO), created.view.id, { expectedVersion: 1, name: 'Velha SINTETICO' })))
      .toMatchObject({ code: 'REPORT_CONCURRENT_UPDATE', statusCode: 409 });
    expect(events.map((event) => event.action)).toEqual(['reports.view.created', 'reports.view.shared', 'reports.view.updated']);
  });

  it('"só os seus": o financeiro não edita nem arquiva a visão da empresa de outra pessoa (403 ACCESS_OWN_ONLY); o dono da visão privada edita e arquiva com relatórios: ver', async () => {
    const { service, actor } = fixture();
    const doAdmin = await service.create(actor(ADMIN), { name: 'Do admin SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} });
    await service.share(actor(ADMIN), doAdmin.view.id, { previewHash: (await service.sharePreview(ADMIN, doAdmin.view.id)).previewHash });
    expect(await failure(() => service.edit(actor(FIN), doAdmin.view.id, { expectedVersion: 1, name: 'Tentativa SINTETICO' })))
      .toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await failure(() => service.archive(actor(FIN), doAdmin.view.id))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    const daLeitura = await service.create(actor(LEITURA), { name: 'Minha SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} });
    expect((await service.edit(actor(LEITURA), daLeitura.view.id, { expectedVersion: 1, name: 'Renomeada SINTETICO' })).view.version).toBe(2);
    expect((await service.archive(actor(LEITURA), daLeitura.view.id)).replayed).toBe(false);
    expect((await service.archive(actor(LEITURA), daLeitura.view.id)).replayed).toBe(true);
    expect((await service.list(LEITURA)).map((view) => view.name)).toEqual(['Do admin SINTETICO']);
  });

  it('só dono e administrador compartilham (R-F6-01); previewHash velho → 409 REPORT_PREVIEW_STALE', async () => {
    const { service, actor } = fixture();
    const created = await service.create(actor(LEITURA), { name: 'Da leitura SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} });
    expect(await failure(() => service.sharePreview(LEITURA, created.view.id))).toMatchObject({ code: 'ACCESS_ACTION_DENIED', statusCode: 403 });
    const doFin = await service.create(actor(FIN), { name: 'Do financeiro SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} }).catch(() => null);
    expect(doFin).toBeNull(); // o financeiro não abre vendas (404 acima); a regra de compartilhar vale para a visão própria abaixo
    const own = await service.create(actor(ADMIN), { name: 'Do admin SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} });
    const preview = await service.sharePreview(ADMIN, own.view.id);
    await service.edit(actor(ADMIN), own.view.id, { expectedVersion: 1, name: 'Mudou SINTETICO' });
    expect(await failure(() => service.share(actor(ADMIN), own.view.id, { previewHash: preview.previewHash }))).toMatchObject({ code: 'REPORT_PREVIEW_STALE', statusCode: 409 });
  });
});

describe('F6-D1: o que o código das definições e visões grava (estático)', () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const repository = source('../api/src/reports/views/views.repository.ts');
  const migration = source('../api/src/database/migration/scripts/20261221000200_f6_relatorios.sql');

  /** As colunas que a B1 liberou ao dz23_app para UPDATE em cada tabela (lidas da própria migração). */
  function grantedColumns(table: string): string[] {
    const match = new RegExp(`GRANT UPDATE \\(([^)]+)\\) ON TABLE public\\.${table} TO dz23_app`, 'u').exec(migration);
    expect(match, table).not.toBeNull();
    return match![1]!.split(',').map((column) => column.trim());
  }

  /** As colunas que cada UPDATE do repositório atribui (lado esquerdo de cada `coluna =` entre SET e WHERE). */
  function assignedColumns(table: string): string[][] {
    const statements = [...repository.matchAll(new RegExp(`UPDATE public\\.${table} AS \\w+\\s+SET ([\\s\\S]+?)\\s+WHERE`, 'gu'))];
    expect(statements.length, table).toBeGreaterThan(0);
    return statements.map((statement) => [...statement[1]!.matchAll(/(?:^|,)\s*([a-z_]+)\s*=/gu)].map((assignment) => assignment[1]!));
  }

  it('todo UPDATE das definições e das visões só atribui colunas que a B1 liberou (nunca dono, escopo, autoria, fonte nem chave)', () => {
    for (const table of ['report_definitions', 'report_saved_views']) {
      const allowed = grantedColumns(table);
      for (const columns of assignedColumns(table)) {
        expect(columns.length, table).toBeGreaterThan(0);
        for (const column of columns) expect(allowed, `${table}.${column}`).toContain(column);
        for (const forbidden of ['owner_id', 'tenant_id', 'company_id', 'created_by', 'idempotency_key', 'request_fingerprint', 'target_kind', 'report_key', 'definition_id']) {
          expect(columns, `${table}: ${forbidden}`).not.toContain(forbidden);
        }
      }
    }
    // as versões são só-inserção: nenhum UPDATE nelas
    expect(repository).not.toMatch(/UPDATE public\.report_definition_versions/u);
    expect(repository).not.toMatch(/DELETE FROM/iu);
  });

  it('definições e visões NÃO passam pelo caminho dos registros de workspace (aviso da TRIAGEM-W2 #19)', () => {
    for (const path of ['../api/src/reports/builder/definitions.service.ts', '../api/src/reports/views/views.service.ts', '../api/src/reports/views/views.repository.ts',
      '../api/src/plugins/reports-builder.ts']) {
      const text = source(path);
      expect(text, path).not.toMatch(/workspaceAccessTarget|requireWorkspaceAccess|requireWorkspaceActionFirst|workspaceListAccess|filterByAccess|workspace_records|WorkspaceRecordsService/u);
    }
  });
});
