import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { readCompanyTimeZone } from '../api/src/companies/business-time-zone.js';
import { CompanySettingsRepository } from '../api/src/companies/settings/company-settings.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, postgresFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { TitlesContext } from '../api/src/finance/ledger/titles.service.js';

/*
 * F3-FUSO no Postgres real (banco descartável dz23_f3_fuso, migrações até a 20261203001799):
 *   - public.companies.timezone: padrão America/Sao_Paulo, CHECK recusa o que não é nome IANA conhecido;
 *   - o app (dz23_app, RLS da empresa) lê o fuso da própria empresa; a lista do worker (dz23_scheduler) traz o fuso;
 *   - título vencendo em 10/12 às 23h30 de Rio Branco (04h30 UTC do dia 11): não vencido lá, vencido em São Paulo;
 *   - o down recusa (à prova de RLS: mesmo sem a política do migrador) enquanto houver empresa fora do padrão.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const NOW = new Date('2026-12-11T04:30:00.000Z');
const dono = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
const down = readFileSync(resolve(import.meta.dirname, '../api/src/database/migration/scripts/down/20261203001799_f3_fuso_empresa.sql'), 'utf8');
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations', 'accounting_events'] as const;

describeWithDatabase('F3-FUSO: fuso de negócio por empresa no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  async function company(timeZone?: string): Promise<{ tenantId: string; companyId: string }> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-FUSO', 'active')",
      [scope.companyId, scope.tenantId, `company-f3fuso-${scope.companyId}`]);
    if (timeZone) await admin.query('UPDATE companies SET timezone = $1 WHERE id = $2', [timeZone, scope.companyId]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FUSO', 'active')", [tenantId, `tenant-f3fuso-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_dunning_steps', 'fin_dunning_policies', 'fin_dre_lines', 'fin_dre_layouts', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'fin_settings']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('empresa nova nasce com America/Sao_Paulo; nome IANA conhecido é aceito; abreviação, deslocamento e nome inventado são recusados', async () => {
    const scope = await company();
    expect((await admin.query('SELECT timezone FROM companies WHERE id = $1', [scope.companyId])).rows[0].timezone).toBe('America/Sao_Paulo');
    for (const zone of ['America/Rio_Branco', 'America/Noronha', 'America/Manaus', 'America/Cuiaba']) {
      await admin.query('UPDATE companies SET timezone = $1 WHERE id = $2', [zone, scope.companyId]);
    }
    for (const zone of ['BRT', 'UTC-3', '-03', 'America/Nao_Existe', 'america/sao_paulo', '']) {
      const error = await admin.query('UPDATE companies SET timezone = $1 WHERE id = $2', [zone, scope.companyId]).then(() => null, (failure: { code?: string; constraint?: string }) => failure);
      expect(error, zone).toMatchObject({ code: '23514', constraint: 'companies_timezone_check' });
    }
  });

  it('o app lê o fuso da PRÓPRIA empresa (RLS); a lista do worker traz o fuso e só o agendador executa', async () => {
    const rio = await company('America/Rio_Branco');
    expect(await database.withTenantScope(rio, (tx) => readCompanyTimeZone(tx, rio))).toBe('America/Rio_Branco');
    const other = await company('America/Noronha');
    // Outra empresa do mesmo inquilino, lida no escopo de "rio": o RLS não deixa ver → padrão.
    expect(await database.withTenantScope(rio, (tx) => readCompanyTimeZone(tx, other))).toBe('America/Sao_Paulo');
    const listed = (await admin.query('SELECT tenant_id, company_id, timezone FROM dz23_private.finance_worker_company_zones() WHERE tenant_id = $1', [tenantId])).rows;
    expect(listed).toEqual(expect.arrayContaining([{ tenant_id: tenantId, company_id: rio.companyId, timezone: 'America/Rio_Branco' }]));
    const grants = (await admin.query(`SELECT pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.finance_worker_company_zones()', 'EXECUTE') AS scheduler,
      pg_catalog.has_function_privilege('dz23_app', 'dz23_private.finance_worker_company_zones()', 'EXECUTE') AS app`)).rows[0];
    expect(grants).toEqual({ scheduler: true, app: false });
  });

  it('configuração da empresa (dz23_app): grava o fuso em companies.timezone na mesma transação e devolve; nome inválido desfaz tudo', async () => {
    const scope = await company();
    const repository = new CompanySettingsRepository(database);
    const saved = await repository.upsert({ ...scope, actorId: 'dono-fuso', patch: { tradeName: 'Loja do Acre', businessTimezone: 'America/Rio_Branco' } });
    expect(saved).toMatchObject({ tradeName: 'Loja do Acre', businessTimezone: 'America/Rio_Branco' });
    expect((await repository.get(scope))?.businessTimezone).toBe('America/Rio_Branco');
    const error = await repository.upsert({ ...scope, actorId: 'dono-fuso', patch: { tradeName: 'Outro nome', businessTimezone: 'BRT' } })
      .then(() => null, (failure: { cause?: { code?: string }; code?: string }) => failure.cause?.code ?? failure.code);
    expect(error).toBe('23514');
    expect(await repository.get(scope)).toMatchObject({ tradeName: 'Loja do Acre', businessTimezone: 'America/Rio_Branco' });
  });

  it('título de 10/12 às 23h30 de Rio Branco: não vencido lá; na empresa de São Paulo (já dia 11) vencido', async () => {
    const results: Record<string, number> = {};
    for (const zone of ['America/Rio_Branco', 'America/Sao_Paulo']) {
      const scope = await company(zone);
      const titles = new FinanceTitlesService({ backend: postgresFinanceTitlesBackend(database), attachments: new InMemoryFinanceAttachmentStore(), charges: null, now: () => NOW });
      const ctx: TitlesContext = { scope, actorId: 'dono-fuso', access: dono, audit: async () => undefined };
      await titles.createDocument(ctx, { direction: 'receber', description: 'Venda F3-FUSO', competenceDate: '2026-12-01', ownerId: 'dono-fuso', fineBp: 200,
        interestMonthlyBp: 100, allocations: [{ categoryId: defaultCategoryId(scope, 'vendas_produtos'), amountCents: 30_000 }],
        installments: [{ dueDate: '2026-12-10', amountCents: 30_000 }], idempotencyKey: `fuso-${randomUUID()}` });
      results[zone] = (await titles.list(ctx, { status: 'vencida' })).total;
      const occurredOn = (await admin.query('SELECT occurred_on::text AS d FROM accounting_events WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId])).rows;
      expect(occurredOn, zone).toEqual([{ d: zone === 'America/Rio_Branco' ? '2026-12-10' : '2026-12-11' }]);
    }
    expect(results).toEqual({ 'America/Rio_Branco': 0, 'America/Sao_Paulo': 1 });
  });

  it('down recusa com empresa fora do padrão — mesmo sem a política do migrador (à prova de RLS) — e não muda nada', async () => {
    await company('America/Manaus');
    await admin.query('BEGIN');
    try {
      await admin.query('DROP POLICY companies_migrator ON public.companies');
      // F3-FIX9: com a 001801 aplicada o down recusa antes, por ordem inversa; aqui só se testa a recusa por dado.
      await admin.query("DELETE FROM public.schema_migrations WHERE filename = '20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql'");
      await admin.query('SAVEPOINT recusa');
      const refusal = await admin.query(down).then(() => null, (error: { message?: string }) => error.message ?? String(error));
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      expect(refusal).toBe('DZ23_F3_FUSO_DOWN_HAS_ROWS');
      const column = (await admin.query("SELECT pg_catalog.count(*)::int AS n FROM pg_catalog.pg_attribute WHERE attrelid = 'public.companies'::regclass AND attname = 'timezone' AND NOT attisdropped")).rows[0];
      expect(column).toEqual({ n: 1 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down com a 001801 aplicada recusa por ordem inversa (F3-FIX9) e não muda nada; o down completo roda no ciclo (migration-cycle)', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      const refusal = await admin.query(down).then(() => null, (error: { message?: string }) => error.message ?? String(error));
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      expect(refusal).toBe('DZ23_F3_FUSO_DOWN_DEPENDENT_MIGRATION:20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql');
      const column = (await admin.query("SELECT pg_catalog.count(*)::int AS n FROM pg_catalog.pg_attribute WHERE attrelid = 'public.companies'::regclass AND attname = 'timezone' AND NOT attisdropped")).rows[0];
      expect(column).toEqual({ n: 1 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
