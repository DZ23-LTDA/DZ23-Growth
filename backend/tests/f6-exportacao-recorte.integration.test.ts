import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { decideAccess } from '../api/src/access-control/access-policy.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { buildReportResult, metricLookupOf, postgresReportReadExecutor, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresRequesterAccess } from '../api/src/reports/export/export-jobs.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { EXPORT_MAX_ATTEMPTS, ReportExportService } from '../api/src/reports/export/export.service.js';
import { cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { z } from 'zod';
import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { ReportScope } from '../api/src/reports/engine/index.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F6-W4 no Postgres real (dz23_app, RLS forçado), com o acesso lido do BANCO (vínculo, papel e unidades):
 *   - a pessoa que perdeu uma unidade depois de exportar não baixa mais o arquivo com as linhas dela, nem pela rotina;
 *   - o pedido que ficou `gerando` numa queda volta a ser pego por outro processo depois de 15 min e fica pronto; o que cai
 *     sempre para em EXPORT_MAX_ATTEMPTS;
 *   - migração 20261222000700: privilégios, limites, isolamento e ciclo up → down → up.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MIGRATION = '20261222000700_f6_exportacoes_recorte_tentativas.sql';
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const START = new Date('2026-12-21T15:00:00.000Z');
const TIME_ZONE = 'America/Sao_Paulo';
const FONTE = { kind: 'biblioteca', reportKey: 'sintetico_unidades' } as const;

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_unidades', label: 'Unidades SINTETICO', unit: 'contagem', basis: 'posicao', origin: { tables: ['business_units'], columns: ['id'] },
  formula: 'contagem das unidades SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'],
  revealedBy: [{ resource: 'reports', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});

/** Relatório SINTETICO com uma linha por unidade VISÍVEL para quem o executa. */
const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string; codigo: string }> = {
  key: 'sintetico_unidades', title: 'Unidades SINTETICO', module: 'reports',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    const result = await ctx.tx.execute(sql`SELECT id::text AS id, code AS codigo FROM public.business_units
      WHERE tenant_id = ${ctx.tenantId} AND company_id = ${ctx.companyId} ORDER BY code, id`);
    const rows = (result.rows as Array<{ id: string; codigo: string }>).filter((row) => ctx.businessUnitIds === null || ctx.businessUnitIds.includes(row.id));
    return buildReportResult(ctx, {
      reportKey: 'sintetico_unidades', title: 'Unidades SINTETICO', period: f.period, columns: [{ key: 'codigo', label: 'Código', kind: 'texto' }],
      rows, page: { page: f.page, pageSize: f.pageSize, total: rows.length }, totals: {}, reconciliation: [], metrics: ['sintetico_unidades'], limitations: [],
    }, lookup);
  },
};

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}
const errorOf = async (work: Promise<unknown>) => work.then(() => ({ code: 'NO_ERROR', message: '' }), (error: unknown) => error as { code?: string; message: string });

describeWithDatabase('FIX-F6-W4: recorte de acesso e tentativas da exportação no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const storage = new MemoriaArmazenamento();
  const user = `w4-leitura-${randomUUID().slice(0, 8)}`;
  let database: DatabaseService;
  let trail: AuditTrailService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const units: string[] = [];

  /** Um serviço novo = outro processo do worker (ou da API), com o relógio dado. */
  const service = (now: Date) => new ReportExportService<unknown>({
    backend: postgresReportExportBackend(database), storage, executor: postgresReportReadExecutor(database), reports: [RELATORIO], metricLookup: lookup, clock: () => now,
  });
  const resolver = () => postgresRequesterAccess(postgresReportExportBackend(database), new AccessService(new DatabaseAccessRepository(database)));
  const audit = () => ({ sink: trail, request: { id: 'req-fix-f6-w4' } });
  const minutes = (count: number) => new Date(START.getTime() + count * 60_000);
  const round = (now: Date) => service(now).generatePending({ scope: { ...A, timeZone: TIME_ZONE }, now, audit: audit(), requesterAccess: resolver() });

  /** O escopo da pessoa como o servidor o monta agora: papel e unidades do banco. */
  async function scopeNow(): Promise<ReportScope> {
    const found = await resolver()(A, user);
    if (!found) throw new Error('pessoa SINTETICA sem vínculo');
    return reportScopeOf({ ...A, actorId: user, access: found.access, memberBusinessUnitIds: found.businessUnitIds, timeZone: TIME_ZONE, now: START });
  }
  async function asApp<T>(scope: EstoqueScope, work: () => Promise<T>, end: 'COMMIT' | 'ROLLBACK' = 'ROLLBACK'): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(end);
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }
  const setUnit = (unitId: string, status: 'ACTIVE' | 'REVOKED') => asApp(A, () => app.query('UPDATE public.business_unit_memberships SET status = $1 WHERE user_id = $2 AND business_unit_id = $3',
    [status, user, unitId]), 'COMMIT');
  const rowOf = async (id: string) => (await admin.query<{ status: string; attempts: number; error_code: string | null; access_scope: { businessUnitIds: string[] } | null }>(
    'SELECT status, attempts, error_code, access_scope FROM public.report_exports WHERE id = $1', [id])).rows[0]!;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    [A, B] = (await createTenantWithCompanies(admin, 'fix-f6-w4', 2)).scopes as [EstoqueScope, EstoqueScope];
    for (const code of ['W4A1-SINTETICO', 'W4A2-SINTETICO']) units.push(await createBusinessUnit(admin, A, code));
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'viewer', 'active')", [randomUUID(), A.tenantId, A.companyId, user]);
    for (const unitId of units) {
      await asApp(A, () => app.query(`INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, 'MEMBER', 'ACTIVE', 'teste', now(), now())`, [randomUUID(), A.tenantId, A.companyId, unitId, user]), 'COMMIT');
    }
  });

  afterAll(async () => {
    if (A) {
      for (const table of ['report_exports', 'business_unit_memberships', 'company_memberships']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [A.tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('perdeu uma unidade depois de exportar → 403, na hora e em segundo plano; com a unidade de volta, baixa', async () => {
    const before = await scopeNow();
    expect(before.businessUnitIds).toEqual([...units].sort());
    const ctx = async () => ({ scope: await scopeNow(), audit: audit() });
    const sync = await service(START).exportNow(await ctx(), FONTE, {}, 'csv');
    expect(Buffer.from(sync.file.body).toString('utf8')).toContain('W4A2-SINTETICO');
    const pedido = await service(START).requestExport(await ctx(), { source: FONTE, query: {}, format: 'csv' });
    expect(await round(minutes(1))).toMatchObject({ processed: 1 });
    expect((await rowOf(pedido.export.id)).access_scope).toMatchObject({ businessUnitIds: [...units].sort() });
    await setUnit(units[1]!, 'REVOKED');
    try {
      for (const id of [sync.export.id, pedido.export.id]) {
        expect(await errorOf(service(START).download(await ctx(), id))).toMatchObject({ code: 'ACCESS_SCOPE_DENIED', statusCode: 403 });
      }
      // Exportar de novo funciona, só com o que ela vê agora.
      const novo = await service(START).exportNow(await ctx(), FONTE, {}, 'csv');
      expect(Buffer.from(novo.file.body).toString('utf8')).not.toContain('W4A2-SINTETICO');
      await expect(service(START).download(await ctx(), novo.export.id)).resolves.toBeDefined();
    } finally {
      await setUnit(units[1]!, 'ACTIVE');
    }
    await expect(service(START).download(await ctx(), sync.export.id)).resolves.toMatchObject({ expiresInSeconds: 300 });
  });

  it('queda no meio: o pedido "gerando" volta depois de 15 min em outro processo e fica pronto; o que cai sempre para no teto', async () => {
    const backend = postgresReportExportBackend(database);
    const crash = (now: Date) => backend.transaction(A, (tx) => backend.repository.claimNext(tx, A, { now, staleBefore: new Date(now.getTime() - 15 * 60_000), actor: 'worker-caiu' }));
    const ctx = { scope: await scopeNow(), audit: audit() };
    const pedido = await service(START).requestExport(ctx, { source: FONTE, query: {}, format: 'csv' });
    expect((await crash(START))?.id).toBe(pedido.export.id);
    expect(await round(minutes(10))).toMatchObject({ processed: 0, failed: 0 });
    expect(await rowOf(pedido.export.id)).toMatchObject({ status: 'gerando', attempts: 1 });
    expect(await round(minutes(16))).toMatchObject({ processed: 1 });
    expect(await rowOf(pedido.export.id)).toMatchObject({ status: 'pronto', attempts: 2 });

    const veneno = await service(START).requestExport(ctx, { source: FONTE, query: {}, format: 'xlsx' });
    for (let attempt = 0; attempt < EXPORT_MAX_ATTEMPTS; attempt += 1) expect((await crash(minutes(100 + attempt * 16)))?.id).toBe(veneno.export.id);
    expect(await round(minutes(100 + EXPORT_MAX_ATTEMPTS * 16))).toMatchObject({ failed: 1, codes: ['REPORT_EXPORT_DESISTIU'] });
    expect(await rowOf(veneno.export.id)).toMatchObject({ status: 'falhou', error_code: 'REPORT_EXPORT_DESISTIU' });
    const audited = await admin.query("SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'reports.export.failed' AND record_id = $2", [A.tenantId, veneno.export.id]);
    expect(audited.rows[0]).toEqual({ n: 1 });
  });

  it('banco: UPDATE só nas colunas de estado; recorte só objeto; a empresa B não muda o recorte da A', async () => {
    const privileges = await admin.query(`SELECT has_column_privilege('dz23_app', 'public.report_exports', 'access_scope', 'UPDATE') AS recorte,
      has_column_privilege('dz23_app', 'public.report_exports', 'attempts', 'UPDATE') AS tentativas, has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'UPDATE') AS filtros,
      has_table_privilege('dz23_app', 'public.report_exports', 'DELETE') AS apagar`);
    expect(privileges.rows[0]).toEqual({ recorte: true, tentativas: true, filtros: false, apagar: false });
    const id = (await admin.query<{ id: string }>("SELECT id::text AS id FROM public.report_exports WHERE tenant_id = $1 AND status = 'pronto' LIMIT 1", [A.tenantId])).rows[0]!.id;
    expect(await errorOf(asApp(A, () => app.query("UPDATE public.report_exports SET access_scope = '[]'::jsonb WHERE id = $1", [id])))).toMatchObject({ code: '23514' });
    expect(await errorOf(asApp(A, () => app.query('UPDATE public.report_exports SET attempts = 1001 WHERE id = $1', [id])))).toMatchObject({ code: '23514' });
    expect((await asApp(B, () => app.query('UPDATE public.report_exports SET access_scope = NULL WHERE id = $1', [id]))).rowCount).toBe(0);
  });

  it('ciclo up → down → up numa transação desfeita; o down recusa com arquivo pronto', async () => {
    const read = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8');
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT com_dados');
      expect((await errorOf(admin.query(read(`down/${MIGRATION}`)))).message).toContain('DZ23_F6_EXPORTACOES_RECORTE_DOWN_COM_DADOS');
      await admin.query('ROLLBACK TO SAVEPOINT com_dados');
      await admin.query("UPDATE public.report_exports SET status = 'expirado' WHERE status = 'pronto'");
      await admin.query(read(`down/${MIGRATION}`));
      const columns = `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'report_exports' AND column_name IN ('access_scope', 'attempts')`;
      expect((await admin.query(columns)).rows[0]).toEqual({ n: 0 });
      await admin.query(read(MIGRATION));
      expect((await admin.query(columns)).rows[0]).toEqual({ n: 2 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});