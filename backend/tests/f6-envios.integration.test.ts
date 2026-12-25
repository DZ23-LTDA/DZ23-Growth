import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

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
import { cmvReport } from '../api/src/reports/library/cmv.report.js';
import { inventoryReport } from '../api/src/reports/library/inventory.report.js';
import { RESERVATION_STALE_MS, ScheduledDeliveryRunner } from '../api/src/reports/schedules/delivery.job.js';
import { createReportEmailResolver } from '../api/src/reports/schedules/report-email.js';
import { readReportsEmailEnv } from '../api/src/reports/schedules/schedule-env.js';
import { workerModuleEnabled } from '../api/src/reports/schedules/module-enabled.js';
import { postgresReportScheduleBackend } from '../api/src/reports/schedules/schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { z } from 'zod';
import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { ReportEmailResolver } from '../api/src/reports/schedules/report-email.js';
import type { MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-E1 (REQ-F6-018 a REQ-F6-022; R-F6-21) no Postgres real (dz23_app, RLS forçado) e com o simulador de mensagens em loopback:
 * reservas só-inserção e únicas, isolamento entre empresas, duas rodadas simultâneas → um e-mail por destinatário, reserva sem
 * resultado → incerta sem reenvio, e o ciclo up → down → up da 20261222000500. Dados SINTETICOS, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MIGRATION = '20261222000500_f6_reservas_entrega.sql';
const readScript = (name: string) => {
  const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const TZ = 'America/Sao_Paulo';
const SEGUNDA = new Date('2026-12-21T11:00:00.000Z');
const HASH = 'a'.repeat(64);

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_unidades', label: 'Unidades SINTETICO', unit: 'contagem', basis: 'posicao', origin: { tables: ['business_units'], columns: ['id'] },
  formula: 'contagem', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'], revealedBy: [{ resource: 'reports', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});
const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string; codigo: string }> = {
  key: 'sintetico_unidades', title: 'Unidades SINTETICO', module: 'reports',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    const result = await ctx.tx.execute(sql`SELECT id::text AS id, code AS codigo FROM public.business_units WHERE tenant_id = ${ctx.tenantId} AND company_id = ${ctx.companyId} ORDER BY code, id`);
    const rows = result.rows as Array<{ id: string; codigo: string }>;
    return buildReportResult(ctx, {
      reportKey: 'sintetico_unidades', title: 'Unidades SINTETICO', period: f.period, columns: [{ key: 'codigo', label: 'Código', kind: 'texto' }],
      rows, page: { page: f.page, pageSize: f.pageSize, total: rows.length }, totals: {}, reconciliation: [], metrics: ['sintetico_unidades'], limitations: [],
    }, lookup);
  },
};

/** FIX-F6-RISCO: as mesmas linhas, com o portão VERDADEIRO dos relatórios de estoque e de CMV. */
const comPortaoDe = (chave: string, portao: typeof RELATORIO.access): typeof RELATORIO => ({
  ...RELATORIO, key: chave, access: portao, run: async (ctx, f) => ({ ...(await RELATORIO.run(ctx, f)), reportKey: chave }),
});
const RELATORIOS = [RELATORIO, comPortaoDe('sintetico_estoque', inventoryReport.access), comPortaoDe('sintetico_cmv', cmvReport.access)];

type PgError = { code?: string; message?: string };
const errorOf = async (promise: Promise<unknown>): Promise<PgError> => promise.then(() => ({ code: 'NO_ERROR' }), (error: unknown) => error as PgError);

describeWithDatabase('F6-E1: envios agendados no Postgres real (dz23_app, RLS forçado)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let trail: AuditTrailService;
  let simulator: MessagesSimulator;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const users = { dono: randomUUID(), leitura: randomUUID(), vendas: randomUUID(), estoqueMeus: randomUUID() };
  const objects = new Map<string, Uint8Array>();
  const clock = { now: SEGUNDA };

  const audit = () => ({ sink: trail, request: { id: 'req-f6-e1' } });
  const ownerAccess = (): EffectiveAccess => ({ profileId: 'preset:dono', profileName: PRESET_PROFILES.dono.name, isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  const donoCtx = () => ({ scope: reportScopeOf({ ...A, actorId: users.dono, access: ownerAccess(), memberBusinessUnitIds: [], timeZone: TZ, now: clock.now }), audit: audit() });

  const asApp = async <T>(scope: EstoqueScope, work: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  };
  const service = () => new ReportScheduleService<unknown>({ backend: postgresReportScheduleBackend(database), reports: RELATORIOS, clock: () => clock.now });
  function runner(email?: ReportEmailResolver, moduleEnabled?: (scope: { tenantId: string; companyId: string }) => Promise<boolean>) {
    const exportsBackend = postgresReportExportBackend(database);
    return new ScheduledDeliveryRunner<unknown>({
      backend: postgresReportScheduleBackend(database), reports: RELATORIOS, publicBaseUrl: 'http://localhost:5173', clock: () => clock.now,
      exports: new ReportExportService<unknown>({
        backend: exportsBackend, executor: postgresReportReadExecutor(database), reports: RELATORIOS, metricLookup: lookup, clock: () => clock.now,
        storage: {
          async putObject(input) { objects.set(input.key, input.body); }, async deleteObject(key) { objects.delete(key); },
          async createSignedDownloadUrl(input) { return `https://x.test/${input.key}`; },
        },
      }),
      requesterAccess: postgresRequesterAccess(exportsBackend, new AccessService(new DatabaseAccessRepository(database))),
      email: email ?? createReportEmailResolver({ env: readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulator.url }) }),
      ...(moduleEnabled ? { moduleEnabled } : {}),
    });
  }
  const rodar = (email?: ReportEmailResolver) => runner(email).run({ scope: { ...A, timeZone: TZ }, now: clock.now, audit: audit() });

  async function agendar(recipients: string[], reportKey = 'sintetico_unidades'): Promise<string> {
    clock.now = new Date('2026-12-20T12:00:00.000Z');
    const { schedule } = await service().create(donoCtx(), {
      name: `Unidades ${randomUUID().slice(0, 8)} SINTETICO`, source: { kind: 'biblioteca', reportKey }, format: 'csv', filters: { preset: 'mes_atual' },
      frequency: 'semanal', weekday: 1, localTime: '08:00', recipients,
    });
    const { previewHash } = await service().authorizationPreview(donoCtx(), schedule.id);
    await service().authorize(donoCtx(), schedule.id, { previewHash });
    clock.now = SEGUNDA;
    return schedule.id;
  }
  const entregas = async (id: string) => (await admin.query('SELECT recipient_user_id, occurrence_key, status, reason FROM public.report_deliveries WHERE schedule_id = $1 ORDER BY recipient_user_id', [id])).rows;
  const reservar = (scope: EstoqueScope, scheduleId: string, recipient: string, version = 1) => app.query(
    `INSERT INTO public.report_delivery_reservations (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, created_by)
     VALUES ($1, $2, $3, $4, '2026-12-21T08:00', $5, 'sistema:teste')`, [scope.tenantId, scope.companyId, scheduleId, version, recipient]);

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    simulator = await startMessagesSimulator();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'f6-e1', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await createBusinessUnit(admin, A, 'A1-SINTETICO');
    for (const [key, role] of [['dono', 'company_owner'], ['leitura', 'viewer'], ['vendas', 'sales']] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `e1-${users[key]}@exemplo.test`, `${key} SINTETICO`]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), A.tenantId, A.companyId, users[key], role]);
    }
  });

  beforeEach(async () => {
    // Cada caso começa sem agendamento vencido dos anteriores.
    await admin.query("UPDATE public.report_schedules SET status = 'encerrado' WHERE tenant_id = $1", [tenantId]);
  });

  afterAll(async () => {
    if (tenantId) {
      const history = ['report_delivery_reservations', 'report_deliveries', 'report_schedule_events', 'report_schedule_recipients'];
      const definitions = ['report_definition_versions', 'report_definitions'];
      await admin.query('BEGIN');
      for (const table of [...history, ...definitions]) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of [...history, 'report_schedules', 'report_exports', ...definitions]) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of [...history, ...definitions]) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.users WHERE id = ANY($1::uuid[])', [Object.values(users)]);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown();
    await simulator?.close();
    await app.end();
    await admin.end();
  });

  it('reservas: RLS ENABLE + FORCE, só SELECT e INSERT do dz23_app, só-inserção até para o dono e índice único', async () => {
    const table = 'public.report_delivery_reservations';
    expect((await admin.query('SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid = $1::regclass', [table])).rows[0]).toEqual({ r: true, f: true });
    const privileges = await admin.query(`SELECT p, has_table_privilege('dz23_app', $1, p) AS ok FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p`, [table]);
    expect(Object.fromEntries(privileges.rows.map((row) => [row.p, row.ok]))).toEqual({ SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false });
    const id = await agendar([users.dono]);
    await asApp(A, async () => {
      await reservar(A, id, users.dono);
      await app.query('SAVEPOINT repetida');
      expect((await errorOf(reservar(A, id, users.dono))).code).toBe('23505');
      await app.query('ROLLBACK TO SAVEPOINT repetida');
      await reservar(A, id, users.dono, 2);
      expect((await errorOf(app.query(`DELETE FROM ${table}`))).code).toBe('42501');
    });
    // Pelo repositório, a mesma ocorrência não é reservada de novo nem noutra versão.
    const backend = postgresReportScheduleBackend(database);
    const tentativas: boolean[] = [];
    await expect(backend.transaction(A, async (tx) => {
      for (const scheduleVersion of [1, 1, 2]) {
        tentativas.push(await backend.repository.reserve(tx, A, {
          id: randomUUID(), scheduleId: id, scheduleVersion, occurrenceKey: '2026-12-21T08:00', recipientUserId: users.dono, exportId: null, createdAt: clock.now.toISOString(), createdBy: 'sistema:teste',
        }));
      }
      throw new Error('desfaz SINTETICO');
    })).rejects.toThrow('desfaz SINTETICO');
    expect(tentativas).toEqual([true, false, false]);
    await admin.query('BEGIN');
    try {
      await admin.query(`INSERT INTO ${table} (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id, created_by) VALUES ($1, $2, $3, 1, '2026-12-21T08:00', 'x', 'teste')`, [A.tenantId, A.companyId, id]);
      for (const statement of [`UPDATE ${table} SET created_by = 'y'`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
        await admin.query('SAVEPOINT s');
        expect((await errorOf(admin.query(statement))).message, statement).toContain('DZ23_REPORTS_APPEND_ONLY');
        await admin.query('ROLLBACK TO SAVEPOINT s');
      }
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('empresa B não vê nem grava reserva ou agendamento da A', async () => {
    const id = await agendar([users.dono]);
    await rodar();
    const visible = await asApp(B, () => app.query('SELECT (SELECT count(*) FROM public.report_delivery_reservations)::int AS r, (SELECT count(*) FROM public.report_schedules)::int AS s'));
    expect(visible.rows[0]).toEqual({ r: 0, s: 0 });
    expect((await errorOf(asApp(B, () => reservar(A, id, users.leitura)))).code).toBe('42501');
    // Reserva da B apontando o agendamento da A: a chave composta recusa.
    expect((await errorOf(asApp(B, () => reservar(B, id, users.leitura)))).code).toBe('23503');
    const other = { ...donoCtx(), scope: { ...donoCtx().scope, ...B } };
    expect(await errorOf(service().get(other, id))).toMatchObject({ code: 'REPORT_SCHEDULE_NOT_FOUND' });
  });

  it('duas rodadas simultâneas na mesma ocorrência → um e-mail e uma entrega por destinatário; vendedor sem relatórios → sem_acesso', async () => {
    const id = await agendar([users.dono, users.leitura, users.vendas]);
    const before = simulator.sent.email.length;
    await Promise.all([rodar(), rodar()]);
    // O que uma rodada adiou (arquivo sendo gerado pela outra) sai na seguinte.
    await rodar();
    await rodar();
    const enviados = simulator.sent.email.slice(before);
    expect(enviados.map((item) => item.to).sort()).toEqual([users.dono, users.leitura].map((user) => `e1-${user}@exemplo.test`).sort());
    const rows = await entregas(id);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.status === 'enviada')).toHaveLength(2);
    expect(rows.find((row) => row.recipient_user_id === users.vendas)).toMatchObject({ status: 'pulada', reason: 'sem_acesso' });
    // O mesmo id liga reserva, resultado e a chave enviada ao provedor; a trilha está na empresa certa.
    const linked = await admin.query(`SELECT r.id::text AS id FROM public.report_delivery_reservations AS r JOIN public.report_deliveries AS d ON d.id = r.id AND d.export_id = r.export_id WHERE r.schedule_id = $1`, [id]);
    expect(linked.rows).toHaveLength(2);
    const keys = simulator.requests.map((request) => request.headers['idempotency-key']);
    for (const row of linked.rows) expect(keys.filter((key) => key === `report-delivery:${row.id}`)).toHaveLength(1);
    const audited = await admin.query("SELECT DISTINCT company_id FROM public.audit_trail WHERE action = 'reports.delivery.sent' AND record_id = ANY($1::text[])", [linked.rows.map((row) => row.id)]);
    expect(audited.rows).toEqual([{ company_id: A.companyId }]);
    expect((await admin.query('SELECT next_occurrence_at FROM public.report_schedules WHERE id = $1', [id])).rows[0].next_occurrence_at.toISOString()).toBe('2026-12-28T11:00:00.000Z');
  });

  it('FIX-F6-RISCO: destinatário com "estoque: só os seus" (perfil gravado no banco) → sem_acesso no estoque e no CMV; com o acesso inteiro, recebe', async () => {
    const perfil = randomUUID();
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Estoque só os seus SINTETICO', 'active')", [users.estoqueMeus, `e1-${users.estoqueMeus}@exemplo.test`]);
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [A.tenantId, A.companyId]);
    await admin.query("INSERT INTO public.access_profiles (id, tenant_id, company_id, name, is_system) VALUES ($1, $2, $3, 'Estoque só os seus SINTETICO', false)", [perfil, A.tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.access_profile_grants (tenant_id, company_id, profile_id, resource, actions, own_only)
      VALUES ($1, $2, $3, 'reports', '{view}', false), ($1, $2, $3, 'inventory', '{view,edit}', true)`, [A.tenantId, A.companyId, perfil]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'operator', 'active', $5)", [randomUUID(), A.tenantId, A.companyId, users.estoqueMeus, perfil]);
    const email = `e1-${users.estoqueMeus}@exemplo.test`;
    for (const chave of ['sintetico_estoque', 'sintetico_cmv']) {
      const id = await agendar([users.estoqueMeus], chave);
      const antes = simulator.sent.email.length;
      await rodar();
      expect(await entregas(id), chave).toMatchObject([{ recipient_user_id: users.estoqueMeus, status: 'pulada', reason: 'sem_acesso' }]);
      expect(simulator.sent.email.slice(antes).map((item) => item.to), chave).not.toContain(email);
    }
    // Contraprova: a mesma pessoa, com o estoque inteiro, recebe.
    await admin.query("UPDATE public.access_profile_grants SET own_only = false WHERE profile_id = $1 AND resource = 'inventory'", [perfil]);
    const inteiro = await agendar([users.estoqueMeus], 'sintetico_estoque');
    await rodar();
    expect(await entregas(inteiro)).toMatchObject([{ recipient_user_id: users.estoqueMeus, status: 'enviada' }]);
  });

  it('a reserva está confirmada (visível a outra conexão) quando o provedor é chamado; queda no meio → incerta, sem reenvio', async () => {
    const id = await agendar([users.dono]);
    const seen: number[] = [];
    let calls = 0;
    // Queda no meio do envio: o provedor recebe e o processo nunca grava o resultado.
    const email: ReportEmailResolver = { resolve: async () => ({
      channel: 'email', provider: 'simulador', healthCheck: async () => ({ status: 'ok', checkedAt: '', latencyMs: null, message: '' }),
      async send() {
        calls += 1;
        seen.push((await admin.query('SELECT count(*)::int AS n FROM public.report_delivery_reservations WHERE schedule_id = $1', [id])).rows[0].n);
        return new Promise(() => undefined);
      },
    }) };
    void rodar(email);
    // Espera a leitura feita dentro do envio: a reserva já aparece para outra conexão.
    await expect.poll(() => seen, { timeout: 10_000 }).toEqual([1]);
    const before = simulator.sent.email.length;
    await rodar();
    expect(await entregas(id)).toEqual([]);
    clock.now = new Date(SEGUNDA.getTime() + RESERVATION_STALE_MS + 1_000);
    expect(await rodar()).toMatchObject({ uncertain: 1, sent: 0 });
    await rodar();
    expect(await entregas(id)).toEqual([{ recipient_user_id: users.dono, occurrence_key: '2026-12-21T08:00', status: 'incerta', reason: 'reserva_sem_resultado' }]);
    expect(simulator.sent.email).toHaveLength(before);
    expect(calls).toBe(1);
  });

  it('editar grava a versão nova com a lista nova e nada sai até autorizar de novo', async () => {
    const id = await agendar([users.dono, users.leitura]);
    const { schedule } = await service().edit(donoCtx(), id, { expectedVersion: 1, recipients: [users.leitura] });
    expect(schedule).toMatchObject({ version: 2, status: 'aguardando_autorizacao', recipients: [users.leitura] });
    await rodar();
    expect(await entregas(id)).toEqual([]);
    const { previewHash } = await service().authorizationPreview(donoCtx(), id);
    expect((await service().authorize(donoCtx(), id, { previewHash })).schedule.status).toBe('ativo');
    expect(await errorOf(service().authorize(donoCtx(), id, { previewHash: HASH }))).toMatchObject({ code: 'REPORT_PREVIEW_STALE' });
    const kinds = await admin.query('SELECT kind FROM public.report_schedule_events WHERE schedule_id = $1 ORDER BY created_at, id', [id]);
    expect(kinds.rows.map((row) => row.kind).sort()).toEqual(['autorizado', 'autorizado', 'criado', 'editado']);
  });

  it('relatório personalizado: a versão fica presa pela chave do banco; versão inexistente é recusada', async () => {
    const definition = randomUUID();
    await admin.query(`INSERT INTO public.report_definitions (id, tenant_id, company_id, owner_id, name, dataset_key, definition, created_by) VALUES ($1, $2, $3, $4, 'Personalizado SINTETICO', 'vendas_itens', '{}'::jsonb, 'teste')`, [definition, A.tenantId, A.companyId, users.dono]);
    await admin.query(`INSERT INTO public.report_definition_versions (tenant_id, company_id, definition_id, version, dataset_key, definition, created_by) VALUES ($1, $2, $3, 1, 'vendas_itens', '{}'::jsonb, 'teste')`, [A.tenantId, A.companyId, definition]);
    const withVersion = (version: number) => new ReportScheduleService<unknown>({
      backend: postgresReportScheduleBackend(database), reports: [], clock: () => clock.now, definitions: async () => ({ report: RELATORIO, definitionVersion: version }),
    });
    const body = { name: 'Personalizado SINTETICO', source: { kind: 'personalizado', definitionId: definition }, format: 'csv', frequency: 'mensal', monthDay: 28, localTime: '07:30', recipients: [users.dono] };
    const { schedule } = await withVersion(1).create(donoCtx(), body);
    expect((await withVersion(1).get(donoCtx(), schedule.id)).schedule).toMatchObject({ source: { kind: 'personalizado', definitionId: definition, definitionVersion: 1 }, monthDay: 28, localTime: '07:30', weekday: null });
    // Versão que não existe: a chave estrangeira recusa e nada fica gravado.
    await expect(withVersion(9).create(donoCtx(), body)).rejects.toThrow();
    expect((await admin.query('SELECT count(*)::int AS n FROM public.report_schedules WHERE definition_id = $1', [definition])).rows[0].n).toBe(1);
  });

  it('dono que saiu da empresa → suspenso no banco, com motivo e trilha', async () => {
    const id = await agendar([users.leitura]);
    await admin.query("UPDATE public.company_memberships SET status = 'inactive' WHERE tenant_id = $1 AND user_id = $2", [tenantId, users.dono]);
    try {
      expect(await rodar()).toMatchObject({ suspended: 1, sent: 0 });
    } finally {
      await admin.query("UPDATE public.company_memberships SET status = 'active' WHERE tenant_id = $1 AND user_id = $2", [tenantId, users.dono]);
    }
    expect((await admin.query('SELECT status, suspended_reason FROM public.report_schedules WHERE id = $1', [id])).rows[0]).toEqual({ status: 'suspenso', suspended_reason: 'dono_fora_da_empresa' });
    expect((await admin.query("SELECT count(*)::int AS n FROM public.audit_trail WHERE action = 'reports.schedule.suspended' AND record_id = $1", [id])).rows[0].n).toBe(1);
  });

  it('FIX-F6-W5: módulo desligado na empresa (registro do banco, sem Fastify) → suspenso, nenhum e-mail; ligado de novo e autorizado → sai', async () => {
    // Módulo sem chave de plano: a resposta vem só do registro da empresa.
    const perguntar = workerModuleEnabled(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl })), database);
    const estoque = () => perguntar(A, 'documents');
    expect(await estoque()).toBe(true);
    // Sem licença gravada, um módulo do plano fica fechado, como na API.
    expect(await perguntar(A, 'contracts')).toBe(false);
    const id = await agendar([users.dono]);
    const before = simulator.sent.email.length;
    const record = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'modules', '{"recordType":"module_state","moduleId":"documents","enabled":false}'::jsonb)`, [record, A.tenantId, A.companyId]);
    try {
      expect(await estoque()).toBe(false);
      expect(await perguntar(B, 'documents')).toBe(true);
      expect(await runner(undefined, estoque).run({ scope: { ...A, timeZone: TZ }, now: clock.now, audit: audit() })).toMatchObject({ suspended: 1, sent: 0 });
      expect((await admin.query('SELECT status, suspended_reason FROM public.report_schedules WHERE id = $1', [id])).rows[0]).toEqual({ status: 'suspenso', suspended_reason: 'modulo_desligado' });
      expect(simulator.sent.email).toHaveLength(before);
    } finally {
      await admin.query('DELETE FROM public.workspace_records WHERE id = $1', [record]);
    }
    const { previewHash } = await service().authorizationPreview(donoCtx(), id);
    await service().authorize(donoCtx(), id, { previewHash });
    clock.now = new Date('2026-12-28T11:00:00.000Z');
    expect(await runner(undefined, estoque).run({ scope: { ...A, timeZone: TZ }, now: clock.now, audit: audit() })).toMatchObject({ suspended: 0, sent: 1 });
  });

  it('ciclo up → down → up da 20261222000500 numa transação desfeita; o down recusa com reserva gravada', async () => {
    const up = readScript(MIGRATION);
    const down = readScript(`down/${MIGRATION}`);
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT com_dados');
      expect((await errorOf(admin.query(down))).message).toContain('DZ23_F6_RESERVAS_DOWN_COM_DADOS');
      await admin.query('ROLLBACK TO SAVEPOINT com_dados');
      await admin.query('ALTER TABLE public.report_delivery_reservations DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.report_delivery_reservations');
      await admin.query('ALTER TABLE public.report_delivery_reservations ENABLE TRIGGER USER');
      await admin.query(down);
      expect((await admin.query("SELECT to_regclass('public.report_delivery_reservations') AS t")).rows[0].t).toBeNull();
      await admin.query(up);
      expect((await admin.query("SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'public.report_delivery_reservations'::regclass")).rows[0]).toEqual({ f: true });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
