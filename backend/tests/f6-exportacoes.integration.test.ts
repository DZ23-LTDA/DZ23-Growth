import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { z } from 'zod';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { buildReportResult, metricLookupOf, postgresReportReadExecutor, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresRequesterAccess } from '../api/src/reports/export/export-jobs.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { ReportExportStorage, RequesterAccessResolver } from '../api/src/reports/export/export.service.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-D2 (REQ-F6-016, REQ-F6-017, REQ-F6-037, REQ-F6-046) no Postgres real (banco descartável dz23_f6_d2), como dz23_app
 * (RLS forçado):
 *   - migração 20261222000400: `report_exports.filters` (objeto até 8 kB), sem UPDATE do dz23_app nessa coluna; RLS ENABLE
 *     + FORCE mantidos; ciclo up → down → up numa transação desfeita; o down recusa com filtros gravados;
 *   - a empresa B não lê nem altera a exportação da A (RLS) e o serviço devolve 404;
 *   - corrida de dois workers no mesmo pedido → só um pega (`FOR UPDATE SKIP LOCKED`) e só um arquivo é gerado;
 *   - o worker processa a empresa A e a B AO MESMO TEMPO: cada arquivo só com as linhas da sua empresa, no prefixo dela, e a
 *     trilha `reports.export.created` gravada na mesma transação, na empresa certa;
 *   - o acesso de quem pediu é reconferido no banco (vínculo ativo, papel e unidades); vínculo inativo → sem acesso.
 * Armazenamento em memória (o padrão dos testes de integração de exportação do projeto). Dados SINTETICOS, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const MIGRATION = '20261222000400_f6_exportacoes_filtros.sql';
const NOW = new Date('2026-12-21T15:00:00.000Z');

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_unidades', label: 'Unidades SINTETICO', unit: 'contagem', basis: 'posicao', origin: { tables: ['business_units'], columns: ['id'] },
  formula: 'contagem das unidades SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'],
  revealedBy: [{ resource: 'reports', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});

/** Relatório SINTETICO que lê as unidades da empresa NO `tx` da execução (RLS da empresa decide o que aparece). */
const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string; codigo: string }> = {
  key: 'sintetico_unidades', title: 'Unidades SINTETICO', module: 'reports',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    const result = await ctx.tx.execute(sql`
      SELECT id::text AS id, code AS codigo FROM public.business_units
       WHERE tenant_id = ${ctx.tenantId} AND company_id = ${ctx.companyId}
       ORDER BY code, id LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`);
    const total = await ctx.tx.execute(sql`SELECT count(*)::int AS n FROM public.business_units WHERE tenant_id = ${ctx.tenantId} AND company_id = ${ctx.companyId}`);
    const rows = (result.rows as Array<{ id: string; codigo: string }>).map((row) => ({ id: row.id, codigo: row.codigo }));
    return buildReportResult(ctx, {
      reportKey: 'sintetico_unidades', title: 'Unidades SINTETICO', period: f.period, columns: [{ key: 'codigo', label: 'Código', kind: 'texto' }],
      rows, page: { page: f.page, pageSize: f.pageSize, total: Number((total.rows[0] as { n: number }).n) }, totals: {}, reconciliation: [],
      metrics: ['sintetico_unidades'], limitations: [],
    }, lookup);
  },
};

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

class MemoriaArmazenamento implements ReportExportStorage {
  readonly objects = new Map<string, Uint8Array>();
  async putObject(input: { key: string; body: Uint8Array }) { this.objects.set(input.key, input.body); }
  async deleteObject(key: string) { this.objects.delete(key); }
  async createSignedDownloadUrl(input: { key: string }) { return `https://armazenamento.sintetico.test/${input.key}`; }
}

type PgError = { code?: string; message?: string };
const errorOf = async (promise: Promise<unknown>): Promise<PgError> => promise.then(() => ({ code: 'NO_ERROR' }), (error: unknown) => error as PgError);

describeWithDatabase('F6-D2: exportações no Postgres real (dz23_app, RLS forçado)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unitA = '';
  const storage = new MemoriaArmazenamento();
  let trail: AuditTrailService;
  let service: ReportExportService<unknown>;
  const userA = `d2-leitura-${randomUUID().slice(0, 8)}`;
  const inactive = `d2-inativo-${randomUUID().slice(0, 8)}`;

  const escopo = (company: EstoqueScope, key: PresetProfileKey = 'dono', actorId = `${key}-1`) => reportScopeOf({
    ...company, actorId, access: preset(key), memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW,
  });
  const audit = () => ({ sink: trail, request: { id: 'req-f6-d2' } });
  const requester: RequesterAccessResolver = async () => ({ access: preset('dono'), businessUnitIds: [] });
  const job = (company: EstoqueScope) => ({ scope: { ...company, timeZone: 'America/Sao_Paulo' }, now: NOW, audit: audit(), requesterAccess: requester });
  const asApp = async <T>(scope: EstoqueScope, work: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'f6-d2', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    unitA = await createBusinessUnit(admin, A, 'A1-SINTETICO');
    await createBusinessUnit(admin, A, 'A2-SINTETICO');
    await createBusinessUnit(admin, B, 'B1-SINTETICO');
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'viewer', 'active')", [randomUUID(), A.tenantId, A.companyId, userA]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'viewer', 'inactive')", [randomUUID(), A.tenantId, A.companyId, inactive]);
    await asApp(A, () => app.query("INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'MEMBER', 'ACTIVE', 'teste', now(), now())",
      [randomUUID(), A.tenantId, A.companyId, unitA, userA]).then(() => app.query('COMMIT')));
    service = new ReportExportService<unknown>({
      backend: postgresReportExportBackend(database), storage, executor: postgresReportReadExecutor(database), reports: [RELATORIO], metricLookup: lookup, clock: () => NOW,
    });
  });

  afterAll(async () => {
    if (tenantId) {
      await admin.query('DELETE FROM public.report_exports WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.business_unit_memberships WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('migração 20261222000400: filters (objeto até 8 kB) sem UPDATE do dz23_app; RLS ENABLE + FORCE mantidos', async () => {
    const column = await admin.query(`SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'report_exports' AND column_name = 'filters'`);
    expect(column.rows).toEqual([{ data_type: 'jsonb' }]);
    const privileges = await admin.query(`SELECT has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'UPDATE') AS upd,
      has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'INSERT') AS ins, has_table_privilege('dz23_app', 'public.report_exports', 'DELETE') AS del`);
    expect(privileges.rows[0]).toEqual({ upd: false, ins: true, del: false });
    const rls = await admin.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.report_exports'::regclass`);
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const insert = (filters: string) => asApp(A, () => app.query(
      `INSERT INTO public.report_exports (tenant_id, company_id, requested_by, source_kind, report_key, filters_hash, format, filters, created_by)
       VALUES ($1, $2, 'u', 'biblioteca', 'sintetico_unidades', $3, 'csv', $4::jsonb, 'u')`, [A.tenantId, A.companyId, 'c'.repeat(64), filters]));
    expect(await errorOf(insert('["lista"]'))).toMatchObject({ code: '23514' });
    expect(await errorOf(insert(JSON.stringify({ texto: 'x'.repeat(8200) })))).toMatchObject({ code: '23514' });
    expect(await errorOf(insert(JSON.stringify({ preset: 'personalizado' })))).toMatchObject({ code: 'NO_ERROR' });
  });

  it('a empresa B não lê nem altera a exportação da A (RLS) e o serviço devolve 404 igual ao inexistente', async () => {
    const out = await service.exportNow({ scope: escopo(A), audit: audit() }, { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, {}, 'csv');
    expect(out.export.status).toBe('pronto');
    expect(await service.get({ scope: escopo(B), audit: audit() }, out.export.id).catch((caught: unknown) => caught)).toMatchObject({ code: 'REPORT_EXPORT_NOT_FOUND', statusCode: 404 });
    expect((await service.list({ scope: escopo(B), audit: audit() })).items).toEqual([]);
    const visible = await asApp(B, () => app.query('SELECT count(*)::int AS n FROM public.report_exports WHERE id = $1', [out.export.id]));
    expect(visible.rows[0]).toEqual({ n: 0 });
    const updated = await asApp(B, () => app.query("UPDATE public.report_exports SET status = 'expirado' WHERE id = $1", [out.export.id]));
    expect(updated.rowCount).toBe(0);
    // Chave de objeto da empresa B na linha da A: o banco recusa (prefixo do inquilino e da empresa).
    expect(await errorOf(asApp(A, () => app.query('UPDATE public.report_exports SET storage_key = $2 WHERE id = $1',
      [out.export.id, `tenants/${B.tenantId}/companies/${B.companyId}/reports/exports/${out.export.id}.csv`])))).toMatchObject({ code: '23514' });
    // A trilha foi gravada na mesma transação, na empresa A.
    const audited = await admin.query("SELECT company_id FROM public.audit_trail WHERE tenant_id = $1 AND action = 'reports.export.created' AND record_id = $2", [tenantId, out.export.id]);
    expect(audited.rows).toEqual([{ company_id: A.companyId }]);
  });

  it('corrida de dois workers no mesmo pedido → só um pega (FOR UPDATE SKIP LOCKED) e só um arquivo é gerado', async () => {
    const backend = postgresReportExportBackend(database);
    const pedido = await service.requestExport({ scope: escopo(A), audit: audit() }, { source: { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, query: {}, format: 'csv' });
    let releaseFirst: () => void = () => undefined;
    const firstHolds = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstClaimed: (value: string | null) => void = () => undefined;
    const claimedByFirst = new Promise<string | null>((resolve) => { firstClaimed = resolve; });
    const stale = new Date(NOW.getTime() - 15 * 60_000);
    const first = backend.transaction(A, async (tx) => {
      const row = await backend.repository.claimNext(tx, A, { now: NOW, staleBefore: stale, actor: 'worker-1' });
      firstClaimed(row?.id ?? null);
      await firstHolds;
      return row?.id ?? null;
    });
    expect(await claimedByFirst).toBe(pedido.export.id);
    // O primeiro ainda segura a linha (transação aberta): o segundo pula e não acha nada.
    const second = await backend.transaction(A, (tx) => backend.repository.claimNext(tx, A, { now: NOW, staleBefore: stale, actor: 'worker-2' }));
    expect(second).toBeNull();
    releaseFirst();
    expect(await first).toBe(pedido.export.id);
    // Depois do primeiro confirmar, a linha está "gerando" e ninguém mais a pega até vencer a janela.
    const third = await backend.transaction(A, (tx) => backend.repository.claimNext(tx, A, { now: NOW, staleBefore: stale, actor: 'worker-3' }));
    expect(third).toBeNull();
    // Duas rodadas completas ao mesmo tempo sobre um pedido novo: uma gera, a outra não acha nada.
    const novo = await service.requestExport({ scope: escopo(A), audit: audit() }, { source: { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, query: {}, format: 'xlsx' });
    const before = storage.objects.size;
    const rounds = await Promise.all([service.generatePending(job(A)), service.generatePending(job(A))]);
    expect(rounds.reduce((sum, round) => sum + round.processed, 0)).toBe(1);
    expect(storage.objects.size).toBe(before + 1);
    expect((await service.get({ scope: escopo(A), audit: audit() }, novo.export.id)).export.status).toBe('pronto');
  });

  it('o worker processa a empresa A e a B ao mesmo tempo: cada arquivo só com as linhas da sua empresa, no prefixo dela', async () => {
    const pedidoA = await service.requestExport({ scope: escopo(A), audit: audit() }, { source: { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, query: {}, format: 'csv' });
    const pedidoB = await service.requestExport({ scope: escopo(B), audit: audit() }, { source: { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, query: {}, format: 'csv' });
    const [roundA, roundB] = await Promise.all([service.generatePending(job(A)), service.generatePending(job(B))]);
    expect(roundA.processed).toBeGreaterThanOrEqual(1);
    expect(roundB.processed).toBe(1);
    const keyOf = async (scope: EstoqueScope, id: string) => (await admin.query<{ storage_key: string }>(
      'SELECT storage_key FROM public.report_exports WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [scope.tenantId, scope.companyId, id])).rows[0]!.storage_key;
    const keyA = await keyOf(A, pedidoA.export.id);
    const keyB = await keyOf(B, pedidoB.export.id);
    expect(keyA).toBe(`tenants/${A.tenantId}/companies/${A.companyId}/reports/exports/${pedidoA.export.id}.csv`);
    expect(keyB).toBe(`tenants/${B.tenantId}/companies/${B.companyId}/reports/exports/${pedidoB.export.id}.csv`);
    const textA = Buffer.from(storage.objects.get(keyA)!).toString('utf8');
    const textB = Buffer.from(storage.objects.get(keyB)!).toString('utf8');
    expect(textA).toContain('A1-SINTETICO');
    expect(textA).toContain('A2-SINTETICO');
    expect(textA).not.toContain('B1-SINTETICO');
    expect(textB).toContain('B1-SINTETICO');
    expect(textB).not.toContain('A1-SINTETICO');
    const audited = await admin.query<{ company_id: string; record_id: string }>(
      "SELECT company_id, record_id FROM public.audit_trail WHERE tenant_id = $1 AND action = 'reports.export.created' AND record_id = ANY($2::text[]) ORDER BY company_id",
      [tenantId, [pedidoA.export.id, pedidoB.export.id]]);
    expect(audited.rows).toEqual([{ company_id: A.companyId, record_id: pedidoA.export.id }, { company_id: B.companyId, record_id: pedidoB.export.id }].sort((x, y) => x.company_id.localeCompare(y.company_id)));
  });

  it('o acesso de quem pediu vem do banco: vínculo ativo com papel e unidades; vínculo inativo → sem acesso', async () => {
    const resolve = postgresRequesterAccess(postgresReportExportBackend(database), new AccessService(new DatabaseAccessRepository(database)));
    const active = await resolve(A, userA);
    expect(active?.businessUnitIds).toEqual([unitA]);
    expect(decideAccess(userA, active!.access, { resource: 'reports', action: 'view' }).allowed).toBe(true);
    expect(decideAccess(userA, active!.access, { resource: 'reports', action: 'approve' }).allowed).toBe(false);
    expect(await resolve(A, inactive)).toBeNull();
    expect(await resolve(B, userA)).toBeNull();
  });

  it('a limpeza expira no banco o que venceu (status expirado, objeto apagado, trilha)', async () => {
    const out = await service.exportNow({ scope: escopo(A), audit: audit() }, { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, {}, 'csv');
    const later = { ...job(A), now: new Date(NOW.getTime() + 7 * 86_400_000) };
    const purged = await service.purgeExpired(later);
    expect(purged.expired).toBeGreaterThanOrEqual(1);
    const row = await admin.query('SELECT status, storage_key FROM public.report_exports WHERE id = $1', [out.export.id]);
    expect(row.rows[0]).toMatchObject({ status: 'expirado' });
    expect(storage.objects.has(row.rows[0].storage_key)).toBe(false);
    const audited = await admin.query("SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'reports.export.expired' AND record_id = $2", [tenantId, out.export.id]);
    expect(audited.rows[0]).toEqual({ n: 1 });
  });

  it('ciclo up → down → up da 20261222000400 numa transação desfeita; o down recusa com filtros gravados', async () => {
    const upSql = read(new URL(MIGRATION, scriptsDir));
    const downSql = read(new URL(`down/${MIGRATION}`, scriptsDir));
    await admin.query('BEGIN');
    try {
      // Há linhas com filtros (os casos acima): o down recusa sem mudar nada.
      await admin.query('SAVEPOINT com_dados');
      expect(await errorOf(admin.query(downSql))).toMatchObject({ message: expect.stringContaining('DZ23_F6_EXPORTACOES_DOWN_COM_DADOS') });
      await admin.query('ROLLBACK TO SAVEPOINT com_dados');
      await admin.query('UPDATE public.report_exports SET filters = NULL WHERE filters IS NOT NULL');
      await admin.query(downSql);
      const gone = await admin.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'report_exports' AND column_name = 'filters'`);
      expect(gone.rows[0]).toEqual({ n: 0 });
      await admin.query(upSql);
      const back = await admin.query(`SELECT has_column_privilege('dz23_app', 'public.report_exports', 'filters', 'UPDATE') AS upd`);
      expect(back.rows[0]).toEqual({ upd: false });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
