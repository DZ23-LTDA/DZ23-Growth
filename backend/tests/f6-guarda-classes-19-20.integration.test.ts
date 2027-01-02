import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { RETENTION_POLICIES, retentionPolicy, retentionUntil } from '../api/src/privacy/retention/retention-policy.js';
import { buildReportResult, metricLookupOf, postgresReportReadExecutor, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { EXPORT_RETENTION_DAYS } from '../api/src/reports/export/export-files.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { MEDIA_RETENTION_SYSTEM_ACTOR, MEDIA_RETENTION_YEARS, postgresMediaRetentionRuntime, purgeExpiredMedia } from '../api/src/service-orders/attachments/media-retention.job.js';
import { createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { runDownAutocommitEachStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { deleteServiceOrdersOfTenant } from './helpers/guarda-os-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-GUARDA-19 (R-F6-20; TRIAGEM-W3 #2 e #23) no Postgres REAL (banco descartável dz23_fixg19, todas as migrações; dz23_app com
 * RLS forçado). Dados SINTETICO.
 *   - #2: o autor do expurgo é o da rotina; qualquer outro texto é recusado e nada muda;
 *   - #23: classe 19 v2 e classe 20 v1 na tabela = catálogo, com a v1 da 19 guardada;
 *   - O MESMO prazo no catálogo, na tabela, na função do banco e nas duas rotinas de limpeza (véspera não apaga, o dia apaga);
 *   - ciclo up → down → up e recusa do down fora de transação, sem mudar nada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261222000600_f6_guarda_classes_19_20.sql';
const readSql = (path: string) => {
  const url = new URL(path, scriptsDir);
  if (!existsSync(url)) throw new Error(`arquivo da migração ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const DAY_MS = 86_400_000;
const GENERATED_AT = new Date('2026-12-21T15:00:00.000Z');

const METRICS: MetricDefinition[] = [{
  key: 'sintetico_unidades', label: 'Unidades SINTETICO', unit: 'contagem', basis: 'posicao', origin: { tables: ['business_units'], columns: ['id'] },
  formula: 'contagem das unidades SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'],
  revealedBy: [{ resource: 'reports', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(METRICS);
const filters = reportFiltersSchema({});
const REPORT: LibraryReport<z.infer<typeof filters>, { codigo: string }> = {
  key: 'sintetico_unidades', title: 'Unidades SINTETICO', module: 'reports', filters,
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }),
  async run(ctx, f) {
    const result = await ctx.tx.execute(sql`SELECT code AS codigo FROM public.business_units WHERE tenant_id = ${ctx.tenantId} AND company_id = ${ctx.companyId} ORDER BY code, id`);
    const rows = (result.rows as Array<{ codigo: string }>).map((row) => ({ codigo: row.codigo }));
    return buildReportResult(ctx, {
      reportKey: 'sintetico_unidades', title: 'Unidades SINTETICO', period: f.period, columns: [{ key: 'codigo', label: 'Código', kind: 'texto' }],
      rows, page: { page: f.page, pageSize: f.pageSize, total: rows.length }, totals: {}, reconciliation: [], metrics: ['sintetico_unidades'], limitations: [],
    }, lookup);
  },
};

describeWithDatabase('FIX-GUARDA-19: guarda das classes 19 e 20 e autor do expurgo (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let osModule: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  const clock = { at: new Date('2020-02-29T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const storage = new MemoryServiceOrderStorage();
  const exportObjects = new Map<string, Uint8Array>();
  const exportStorage: ReportExportStorage = {
    async putObject(input) { exportObjects.set(input.key, input.body); },
    async deleteObject(key) { exportObjects.delete(key); },
    async createSignedDownloadUrl(input) { return `https://armazenamento.sintetico.test/${input.key}`; },
  };
  let tenantId = '';
  let A: EstoqueScope;
  const owner = 'dono-fixg19';

  const errorText = (promise: Promise<unknown>) => promise.then(() => 'SEM_ERRO', (error: unknown) => {
    let current = error as { message?: string; cause?: unknown };
    for (let depth = 0; depth < 4 && current?.cause; depth += 1) current = current.cause as { message?: string; cause?: unknown };
    return String(current?.message ?? error);
  });
  const mediaRuntime = () => postgresMediaRetentionRuntime(database, {
    storage: { deleteObject: (key) => storage.deleteObject(key) }, audit: async () => undefined,
  });
  const purgeAs = (attachmentId: string, today: string, actor: string | null) => database.withTenantScope(A, async (tx) =>
    ((await tx.execute(sql`SELECT dz23_private.f6_service_order_media_purge(${A.tenantId}, ${A.companyId}, ${attachmentId}::uuid, ${today}::date, ${actor}) AS ok`)).rows[0] as { ok: boolean }).ok);

  async function closedOrder(closedAt: string): Promise<{ orderId: string; attachmentIds: string[] }> {
    const partyId = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente SINTETICO Guarda', $4, $4, $4)`, [partyId, A.tenantId, A.companyId, owner]);
    const ctx = serviceOrderContext(A, owner, { ownOnly: false });
    clock.at = new Date(new Date(closedAt).getTime() - 3_600_000);
    const { order } = await osModule.orders.open(ctx, {
      customerPartyId: partyId, technicianMemberId: 'tecnico-fixg19', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', description: 'Conserto SINTETICO', qtyMilli: 1000, unitPriceCents: 10000 }],
    }, `fixg19-abrir-${randomUUID()}`);
    await osModule.attachments.addPhoto(ctx, order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(order.id) });
    await osModule.orders.transition(ctx, order.id, 'em_execucao');
    await osModule.orders.transition(ctx, order.id, 'aguardando_aceite');
    const preview = await osModule.acceptance.preview(ctx, order.id);
    clock.at = new Date(closedAt);
    await osModule.acceptance.accept(ctx, order.id, { signerName: 'Cliente SINTETICO Guarda', signerDocument: '52998224725', signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });
    return { orderId: order.id, attachmentIds: (await attachments(order.id)).map((row) => row.id) };
  }

  async function attachments(orderId: string) {
    await adminCompanyScope(admin, A);
    return (await admin.query<{ id: string; object_key: string | null; purged_at: Date | null; purged_by: string | null }>(
      'SELECT id::text AS id, object_key, purged_at, purged_by FROM public.service_order_attachments WHERE service_order_id = $1 ORDER BY kind, id', [orderId])).rows;
  }

  /** O que a rotina da OS vê como vencido: as datas de vencimento desta OS até `today`. */
  const dueDates = async (orderId: string, today: string) => (await mediaRuntime().due(A, today, 1000)).filter((item) => item.orderId === orderId).map((item) => item.dueOn);

  /** Retrato do que a migração muda: linhas da política e as funções (corpo, ACL, dono). */
  const snapshot = async () => (await admin.query<{ policies: string; functions: string; trigger: string }>(`SELECT
      (SELECT string_agg(concat_ws(':', p.policy_class, p.version, p.rule, p.amount, md5(p.legal_basis)), ',' ORDER BY p.class_number, p.version) FROM public.privacy_retention_policies p) AS policies,
      (SELECT string_agg(concat_ws(':', f.proname, md5(f.prosrc), f.prosecdef, f.proowner, f.proconfig::text, f.proacl::text), ',' ORDER BY f.proname)
         FROM pg_catalog.pg_proc f WHERE f.pronamespace = 'dz23_private'::regnamespace AND (f.proname LIKE 'f6\\_service\\_order\\_media\\_%' OR f.proname = 'privacy_retention_until')) AS functions,
      (SELECT t.tgenabled::text FROM pg_catalog.pg_trigger t WHERE t.tgname = 'trg_privacy_retention_policies_append_only') AS trigger`)).rows[0]!;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    osModule = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage, clock });
    const created = await createTenantWithCompanies(admin, 'fixg19', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await createBusinessUnit(admin, A, 'G19-SINTETICO');
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'tecnico-fixg19', 'operator', 'active')",
      [randomUUID(), A.tenantId, A.companyId]);
  }, 180_000);

  afterAll(async () => {
    try {
      if (tenantId) {
        await admin.query('DELETE FROM public.report_exports WHERE tenant_id = $1', [tenantId]);
        await deleteServiceOrdersOfTenant(admin, tenantId);
        for (const table of ['parties', 'company_memberships']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        await cleanupEstoqueTenant(admin, tenantId, [A.companyId]);
      }
    } finally {
      await database?.shutdown();
      await admin.end();
    }
  }, 120_000);

  it('ciclo up → down → up (transação desfeita): o down volta a v1 e a função antiga; a up deixa tudo idêntico', async () => {
    const before = await snapshot();
    await admin.query('BEGIN');
    try {
      await admin.query(readSql(`down/${NAME}`));
      const undone = await snapshot();
      expect(undone.policies).toContain('ordem_servico:1:indeterminado');
      expect(undone.policies).not.toMatch(/ordem_servico:2|exportacao_relatorio/u);
      expect(undone.functions).not.toBe(before.functions);
      expect(undone.trigger).toBe('O');
      expect((await admin.query("SELECT dz23_private.privacy_retention_until('ordem_servico', NULL)::text AS until")).rows[0]).toEqual({ until: null });
      await admin.query(readSql(NAME));
      expect(await snapshot()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it('o down recusa fora de transação, comando a comando, e nada muda; a up recusa semear duas vezes', async () => {
    const before = await snapshot();
    const errors = await runDownAutocommitEachStatement(admin, readSql(`down/${NAME}`));
    expect(errors.map((error) => error.message)).toEqual(['DZ23_F6_GUARDA_CLASSES_DOWN_NOT_IN_TRANSACTION']);
    await admin.query('BEGIN');
    try {
      expect(await errorText(admin.query(readSql(NAME)))).toBe('DZ23_F6_GUARDA_CLASSES_ALREADY_SEEDED');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('a tabela tem as classes 19 (v1 e v2), 20, 21 e 22 iguais ao catálogo', async () => {
    const rows = (await admin.query(`SELECT policy_class AS "policyClass", class_number AS "classNumber", version, title, reference_fact AS "referenceFact", rule, amount,
        follows_linked AS "followsLinked", extended_hold AS "extendedHold", legal_basis AS "legalBasis", after_period AS "afterPeriod", value_origin AS "valueOrigin", a_validar AS "aValidar"
      FROM public.privacy_retention_policies WHERE class_number >= 19 ORDER BY class_number, version`)).rows;
    expect(rows).toHaveLength(5);
    expect(rows).toEqual(RETENTION_POLICIES.filter((policy) => policy.classNumber >= 19).map((policy) => ({ ...policy })));
  });

  it('#2: autor diferente do da rotina (ou nulo, ou com espaço) é recusado e nada muda; com o da rotina, purged_by é a constante', async () => {
    const order = await closedOrder('2020-01-15T15:00:00.000Z');
    const target = order.attachmentIds[0]!;
    const before = await attachments(order.orderId);
    for (const forged of ['dona@empresa', 'sistema:outra-rotina', ` ${MEDIA_RETENTION_SYSTEM_ACTOR}`, '', null]) {
      expect(await errorText(purgeAs(target, '2025-01-15', forged)), String(forged)).toBe('SERVICE_ORDER_MEDIA_PURGE_ACTOR');
    }
    expect(await attachments(order.orderId)).toEqual(before);
    expect(await purgeAs(target, '2025-01-15', MEDIA_RETENTION_SYSTEM_ACTOR)).toBe(true);
    const row = (await attachments(order.orderId)).find((item) => item.id === target)!;
    expect(row).toMatchObject({ object_key: null, purged_by: MEDIA_RETENTION_SYSTEM_ACTOR, purged_at: expect.any(Date) });
  }, 120_000);

  it('classe 19: catálogo = tabela = função = rotina `expurgo-midia-os` (29/02/2020 → 28/02/2025; véspera não apaga, o dia apaga)', async () => {
    const [table] = (await admin.query<{ rule: string; amount: number }>("SELECT rule, amount FROM public.privacy_retention_policies WHERE policy_class = 'ordem_servico' ORDER BY version DESC LIMIT 1")).rows;
    expect(table).toEqual({ rule: retentionPolicy('ordem_servico').rule, amount: retentionPolicy('ordem_servico').amount });
    expect(MEDIA_RETENTION_YEARS * 12).toBe(table!.amount);
    for (const closedOn of ['2020-02-29', '2020-03-31', '2020-12-31', '2021-01-01']) {
      const order = await closedOrder(`${closedOn}T15:00:00.000Z`);
      const expected = retentionUntil('ordem_servico', { factDate: closedOn }).until!;
      const [until] = (await admin.query<{ until: string }>("SELECT dz23_private.privacy_retention_until('ordem_servico', $1::date)::text AS until", [closedOn])).rows;
      expect(until!.until, closedOn).toBe(expected);
      const eve = new Date(Date.parse(`${expected}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
      expect(await dueDates(order.orderId, eve), closedOn).toEqual([]);
      expect(await dueDates(order.orderId, expected), closedOn).toEqual([expected, expected]);
      if (closedOn === '2020-02-29') {
        expect(expected).toBe('2025-02-28');
        await purgeExpiredMedia(mediaRuntime(), A, eve);
        expect((await attachments(order.orderId)).every((row) => row.object_key !== null)).toBe(true);
        expect((await purgeExpiredMedia(mediaRuntime(), A, expected)).failed).toBe(0);
        expect((await attachments(order.orderId)).every((row) => row.object_key === null && row.purged_by === MEDIA_RETENTION_SYSTEM_ACTOR)).toBe(true);
      }
    }
  }, 240_000);

  it('classe 19: a rotina lê o prazo DA TABELA — versão nova muda o vencimento; regra sem prazo não vence nada (transação desfeita)', async () => {
    const order = await closedOrder('2020-06-10T15:00:00.000Z');
    const candidates = async (today: string) => (await admin.query<{ due_on: string }>(
      'SELECT due_on::text AS due_on FROM dz23_private.f6_service_order_media_candidates($1, $2, $3::date) WHERE service_order_id = $4', [A.tenantId, A.companyId, today, order.orderId])).rows.map((row) => row.due_on);
    const addVersion = (version: number, rule: string, amount: number | null) => admin.query(`INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact,
        rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
      VALUES ('ordem_servico', 19, $1, 'SINTETICO', 'sintetico', $2, $3, false, true, 'SINTETICO', 'eliminar_arquivo', 'proposta_tecnica', true, 'teste')`, [version, rule, amount]);
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A);
      expect(await candidates('2025-06-10')).toEqual(['2025-06-10', '2025-06-10']);
      await addVersion(3, 'meses', 72);
      expect(await candidates('2026-06-09')).toEqual([]);
      expect(await candidates('2026-06-10')).toEqual(['2026-06-10', '2026-06-10']);
      await addVersion(4, 'indeterminado', null);
      expect(await candidates('2099-12-31')).toEqual([]);
    } finally {
      await admin.query('ROLLBACK');
    }
  }, 120_000);

  it('classe 20: catálogo = tabela = função = rotina `limpeza-exportacoes` (1 ms antes não apaga; no prazo apaga)', async () => {
    const [table] = (await admin.query<{ rule: string; amount: number }>("SELECT rule, amount FROM public.privacy_retention_policies WHERE policy_class = 'exportacao_relatorio' ORDER BY version DESC LIMIT 1")).rows;
    expect(table).toEqual({ rule: 'dias', amount: retentionPolicy('exportacao_relatorio').amount });
    expect(EXPORT_RETENTION_DAYS).toBe(table!.amount);

    const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const audit = { sink: trail, request: { id: 'req-fixg19' } };
    const service = new ReportExportService<unknown>({
      backend: postgresReportExportBackend(database), storage: exportStorage, executor: postgresReportReadExecutor(database), reports: [REPORT], metricLookup: lookup, clock: () => GENERATED_AT,
    });
    const profile = PRESET_PROFILES.dono;
    const scope = reportScopeOf({
      ...A, actorId: 'dono-1', memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: GENERATED_AT,
      access: { profileId: 'preset:dono', profileName: profile.name, isOwner: profile.isOwner,
        grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } },
    });
    const out = await service.exportNow({ scope, audit }, { kind: 'biblioteca', reportKey: 'sintetico_unidades' }, {}, 'csv');
    const rowOf = async () => {
      await adminCompanyScope(admin, A);
      return (await admin.query<{ status: string; finished_on: string; expires_on: string; kept_seconds: number; until: string }>(`SELECT status,
          (finished_at AT TIME ZONE 'UTC')::date::text AS finished_on, (expires_at AT TIME ZONE 'UTC')::date::text AS expires_on, extract(epoch FROM expires_at - finished_at)::int AS kept_seconds,
          dz23_private.privacy_retention_until('exportacao_relatorio', (finished_at AT TIME ZONE 'UTC')::date)::text AS until
        FROM public.report_exports WHERE id = $1`, [out.export.id])).rows[0]!;
    };
    const row = await rowOf();
    expect(row.kept_seconds).toBe(table!.amount * 86_400);
    expect(row.expires_on).toBe(row.until);
    expect(row.expires_on).toBe(retentionUntil('exportacao_relatorio', { factDate: row.finished_on }).until);

    const round = (now: Date) => service.purgeExpired({ scope: { ...A, timeZone: 'America/Sao_Paulo' }, now, audit });
    const expiry = GENERATED_AT.getTime() + table!.amount * DAY_MS;
    expect(await round(new Date(expiry - 1))).toMatchObject({ expired: 0, failed: 0 });
    expect(exportObjects.size).toBe(1);
    expect(await round(new Date(expiry))).toMatchObject({ expired: 1, failed: 0 });
    expect(exportObjects.size).toBe(0);
    expect((await rowOf()).status).toBe('expirado');
  }, 60_000);
});
