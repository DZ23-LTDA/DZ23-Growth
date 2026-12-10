import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleBillingProvisioningRepository } from '../api/src/billing/provisioning/provisioning.repository.js';
import { DrizzleAdditionalCompanyRepository } from '../api/src/companies/repositories/additional-company.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DEFAULT_CHART, defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { deterministicUuid } from '../shared/src/deterministic-id.js';
import { validEnv } from './helpers/env.js';
import { financeSetupContract } from './helpers/finance-setup-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-B1 no Postgres real (migração 20261203000200_f3_cadastros_financeiros.sql), banco descartável
 * dz23_f3_b1, como dz23_app:
 *   - o contrato do FinanceSetupRepository (o mesmo do repositório em memória);
 *   - o banco recusa sozinho (SQL direto, sem passar pelo repositório): ciclo, profundidade, pai de
 *     outro tipo, segunda conta padrão, categoria de sistema mexida ou criada pelo app, DELETE/TRUNCATE;
 *   - empresa B não lê nem grava linha da A; FK composta não deixa apontar para a A;
 *   - dz23_private.deterministic_uuid em SQL dá o MESMO id que deterministicUuid do TypeScript;
 *   - a função de padrões: dono dz23_migrator, search_path fixo, só dz23_app executa, não confia na
 *     sessão, idempotente;
 *   - empresa criada por "adicionar empresa" e pelo provisionamento da assinatura já nasce com os padrões.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: FinanceScope; b: FinanceScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
};
/** Empresas só para os testes de SQL direto (o contrato usa as de `scopes`). */
const raw = { a: { tenantId: tenants.a, companyId: randomUUID() }, b: { tenantId: tenants.b, companyId: randomUUID() } };
const owner = randomUUID();

type PgError = { code?: string; message?: string; hint?: string };

describeWithDatabase('F3-B1: cadastros financeiros no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const repository = () => new DrizzleFinanceSetupRepository();

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B1', 'active')", [tenantId, `tenant-f3b1-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, raw.a, raw.b]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B1', 'active')",
        [scope.companyId, scope.tenantId, `company-f3b1-${scope.companyId}`]);
    }
    await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Dono B1', 'active')", [owner, `${owner}@example.com`]);
    await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'tenant_owner', 'active')", [randomUUID(), tenants.a, owner]);
    for (const scope of [raw.a, raw.b]) {
      await admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [scope.tenantId, scope.companyId]);
    }
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      // Filhas antes das mães (FK composta do pai).
      for (let round = 0; round < 4; round += 1) {
        await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
      }
      await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM workspaces WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
    await admin.query('DELETE FROM users WHERE id = $1', [owner]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do app com o escopo dado; sempre desfeita. */
  async function asApp<T>(scope: FinanceScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const insertCategory = (scope: FinanceScope, values: { id?: string; name: string; kind: string; parentId?: string | null; systemKey?: string | null }) => app.query(
    `INSERT INTO fin_categories (id, tenant_id, company_id, parent_id, name, kind, dre_group, system_key, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'despesas_operacionais', $7, 'teste-b1')`,
    [values.id ?? randomUUID(), scope.tenantId, scope.companyId, values.parentId ?? null, values.name, values.kind, values.systemKey ?? null],
  );

  financeSetupContract(() => ({
    repository: repository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
  }), () => scopes);

  it('o app roda como dz23_app; a função de padrões: dono dz23_migrator, SECURITY DEFINER, search_path fixo, só dz23_app executa', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query<{ source: string; definer: boolean; owner: string; config: string[]; pub: boolean; app: boolean; scheduler: boolean }>(
      `SELECT prosrc AS source, prosecdef AS definer, pg_get_userbyid(proowner) AS owner, proconfig AS config,
              has_function_privilege('public', oid, 'EXECUTE') AS pub,
              has_function_privilege('dz23_app', oid, 'EXECUTE') AS app,
              has_function_privilege('dz23_scheduler', oid, 'EXECUTE') AS scheduler
         FROM pg_proc WHERE oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::regprocedure`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).not.toContain('current_setting');
    expect(rows[0]).toMatchObject({ definer: true, owner: 'dz23_migrator', config: ['search_path=pg_catalog'], pub: false, app: true, scheduler: false });
    const hkdf = await admin.query<{ pub: boolean; app: boolean; volatility: string }>(
      `SELECT has_function_privilege('public', oid, 'EXECUTE') AS pub, has_function_privilege('dz23_app', oid, 'EXECUTE') AS app, provolatile AS volatility
         FROM pg_proc WHERE oid = 'dz23_private.deterministic_uuid(text, text[])'::regprocedure`,
    );
    expect(hkdf.rows[0]).toEqual({ pub: false, app: false, volatility: 'i' });
  });

  it('HKDF em SQL = deterministicUuid do TypeScript (ASCII, acentos, emoji, parte vazia, info longo)', async () => {
    const vectors: Array<[string, string[]]> = [
      ['dz23:f3:finance-default-category:v1', [tenants.a, scopes.a.companyId, 'tarifas']],
      ['dz23:f3:finance-default-account:v1', ['inquilino', 'empresa', 'caixa']],
      ['dz23:f3:teste:v1', ['Ação à vista', 'São Paulo', '💸']],
      ['dz23:f3:teste:v1', ['']],
      ['x'.repeat(300), ['a', 'b', 'c', 'd']],
    ];
    for (const [info, parts] of vectors) {
      const { rows } = await admin.query<{ id: string }>('SELECT dz23_private.deterministic_uuid($1, $2::text[])::text AS id', [info, parts]);
      expect(rows[0]!.id, `${info} ${parts.join('|')}`).toBe(deterministicUuid(info, parts));
    }
    expect((await errorOf(admin.query("SELECT dz23_private.deterministic_uuid('info', ARRAY['a' || chr(1), 'b'])"))).code).toBe('NO_ERROR');
    expect((await errorOf(admin.query("SELECT dz23_private.deterministic_uuid('', ARRAY['a'])"))).message).toContain('DETERMINISTIC_ID_INFO_INVALID');
    expect((await errorOf(admin.query("SELECT dz23_private.deterministic_uuid('info', ARRAY[]::text[])"))).message).toContain('DETERMINISTIC_ID_PARTS_INVALID');
    expect((await errorOf(admin.query("SELECT dz23_private.deterministic_uuid('info', ARRAY['a', NULL])"))).message).toContain('DETERMINISTIC_ID_PARTS_INVALID');
  });

  it('padrões feitos pela migração/função: ids do SQL = ids do TypeScript; a função não confia na sessão', async () => {
    const { rows } = await admin.query<{ id: string }>('SELECT id::text FROM fin_categories WHERE company_id = $1 ORDER BY position', [raw.a.companyId]);
    expect(rows.map((row) => row.id)).toEqual(DEFAULT_CHART.map((entry) => defaultCategoryId(raw.a, entry.key)));
    const account = await admin.query<{ id: string }>('SELECT id::text FROM fin_bank_accounts WHERE company_id = $1', [raw.a.companyId]);
    expect(account.rows).toEqual([{ id: defaultBankAccountId(raw.a) }]);
    // Sessão da A pedindo a empresa da B com o inquilino da A: recusa, nada criado.
    const outsider = { tenantId: tenants.a, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Sem padrões', 'active')", [outsider.companyId, tenants.b, `f3b1-outsider-${outsider.companyId}`]);
    const mismatch = await errorOf(asApp(raw.a, () => app.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [tenants.a, outsider.companyId])));
    expect(mismatch).toMatchObject({ code: '42501', message: 'FINANCE_DEFAULTS_SCOPE_MISMATCH' });
    const nothing = await admin.query<{ total: string }>('SELECT count(*) AS total FROM fin_categories WHERE company_id = $1', [outsider.companyId]);
    expect(Number(nothing.rows[0]!.total)).toBe(0);
    expect((await errorOf(asApp(raw.a, () => app.query("SELECT dz23_private.f3_provision_finance_defaults('', '')"))))).toMatchObject({ code: '42501' });
  });

  it('isolamento no banco: B não lê, não grava na A e a FK composta não deixa apontar para a A', async () => {
    const seen = await asApp(raw.b, () => app.query<{ total: string }>('SELECT count(*) AS total FROM fin_categories WHERE company_id = $1', [raw.a.companyId]));
    expect(Number(seen.rows[0]!.total)).toBe(0);
    const ownSeen = await asApp(raw.b, () => app.query<{ total: string }>('SELECT count(*) AS total FROM fin_categories'));
    expect(Number(ownSeen.rows[0]!.total)).toBe(22);
    expect((await errorOf(asApp(raw.b, () => insertCategory(raw.a, { name: 'Na A pela B', kind: 'despesa' })))).code).toBe('42501');
    const viaParent = await errorOf(asApp(raw.b, () => insertCategory(raw.b, { name: 'Filha da A', kind: 'despesa', parentId: defaultCategoryId(raw.a, 'aluguel') })));
    expect(viaParent.code).toBe('23503');
    const settingsFk = await errorOf(asApp(raw.b, () => app.query('UPDATE fin_settings SET charges_account_id = $1 WHERE company_id = $2', [defaultBankAccountId(raw.a), raw.b.companyId])));
    expect(settingsFk.code).toBe('23503');
    const updated = await asApp(raw.b, () => app.query("UPDATE fin_categories SET name = 'Tomada' WHERE company_id = $1", [raw.a.companyId]));
    expect(updated.rowCount).toBe(0);
  });

  it('o banco recusa sozinho: ciclo, profundidade, pai de outro tipo, segunda conta padrão e categoria de sistema', async () => {
    const parent = randomUUID();
    const child = randomUUID();
    const grandchild = randomUUID();
    const cycle = await errorOf(asApp(raw.a, async () => {
      await insertCategory(raw.a, { id: parent, name: 'Nível 1', kind: 'despesa' });
      await insertCategory(raw.a, { id: child, name: 'Nível 2', kind: 'despesa', parentId: parent });
      await app.query('UPDATE fin_categories SET parent_id = $1 WHERE id = $2', [child, parent]);
    }));
    expect(cycle).toMatchObject({ code: '23514', message: 'FINANCE_CATEGORY_CYCLE', hint: 'DZ23_FINANCE_CATEGORY_CYCLE' });
    const depth = await errorOf(asApp(raw.a, async () => {
      await insertCategory(raw.a, { id: parent, name: 'Nível 1', kind: 'despesa' });
      await insertCategory(raw.a, { id: child, name: 'Nível 2', kind: 'despesa', parentId: parent });
      await insertCategory(raw.a, { id: grandchild, name: 'Nível 3', kind: 'despesa', parentId: child });
      await insertCategory(raw.a, { name: 'Nível 4', kind: 'despesa', parentId: grandchild });
    }));
    expect(depth).toMatchObject({ code: '23514', message: 'FINANCE_CATEGORY_DEPTH', hint: 'DZ23_FINANCE_CATEGORY_DEPTH' });
    const subtree = await errorOf(asApp(raw.a, async () => {
      await insertCategory(raw.a, { id: parent, name: 'Nível 1', kind: 'despesa' });
      await insertCategory(raw.a, { id: child, name: 'Nível 2', kind: 'despesa', parentId: parent });
      await app.query('UPDATE fin_categories SET parent_id = $1 WHERE id = $2', [defaultCategoryId(raw.a, 'aluguel'), parent]);
      await insertCategory(raw.a, { name: 'Nível 4 pela mudança', kind: 'despesa', parentId: child });
    }));
    expect(subtree).toMatchObject({ message: 'FINANCE_CATEGORY_DEPTH' });
    const kind = await errorOf(asApp(raw.a, () => insertCategory(raw.a, { name: 'Despesa sob receita', kind: 'despesa', parentId: defaultCategoryId(raw.a, 'servicos') })));
    expect(kind).toMatchObject({ code: '23514', message: 'FINANCE_CATEGORY_KIND_MISMATCH' });
    const parentKind = await errorOf(asApp(raw.a, async () => {
      await insertCategory(raw.a, { id: parent, name: 'Pai', kind: 'despesa' });
      await insertCategory(raw.a, { id: child, name: 'Filha', kind: 'despesa', parentId: parent });
      await app.query("UPDATE fin_categories SET kind = 'receita' WHERE id = $1", [parent]);
    }));
    expect(parentKind).toMatchObject({ message: 'FINANCE_CATEGORY_KIND_MISMATCH' });
    const duplicateName = await errorOf(asApp(raw.a, () => insertCategory(raw.a, { name: ' ALUGUEL ', kind: 'despesa' })));
    expect(duplicateName).toMatchObject({ code: '23505' });
    const secondDefault = await errorOf(asApp(raw.a, () => app.query(
      "INSERT INTO fin_bank_accounts (tenant_id, company_id, name, kind, opening_date, is_default, created_by) VALUES ($1, $2, 'Outra padrão', 'corrente', '2027-01-01', true, 'teste-b1')",
      [raw.a.tenantId, raw.a.companyId],
    )));
    expect(secondDefault).toMatchObject({ code: '23505' });
    const inactiveDefault = await errorOf(asApp(raw.a, () => app.query('UPDATE fin_bank_accounts SET active = false WHERE id = $1', [defaultBankAccountId(raw.a)])));
    expect(inactiveDefault).toMatchObject({ code: '23514' });
    for (const statement of [
      "UPDATE fin_categories SET kind = 'receita' WHERE id = $1",
      "UPDATE fin_categories SET dre_group = 'custos' WHERE id = $1",
      'UPDATE fin_categories SET active = false WHERE id = $1',
    ]) {
      const locked = await errorOf(asApp(raw.a, () => app.query(statement, [defaultCategoryId(raw.a, 'tarifas')])));
      expect(locked, statement).toMatchObject({ message: 'FINANCE_SYSTEM_CATEGORY_LOCKED', hint: 'DZ23_FINANCE_SYSTEM_CATEGORY_LOCKED' });
    }
    // system_key não está no GRANT de UPDATE do app; e o app não cria categoria de sistema.
    expect((await errorOf(asApp(raw.a, () => app.query("UPDATE fin_categories SET system_key = 'outra' WHERE id = $1", [defaultCategoryId(raw.a, 'tarifas')])))).code).toBe('42501');
    expect(await errorOf(asApp(raw.a, () => insertCategory(raw.a, { name: 'Falsa de sistema', kind: 'despesa', systemKey: 'falsa' }))))
      .toMatchObject({ message: 'FINANCE_SYSTEM_CATEGORY_LOCKED' });
    // Chaves imutáveis e updated_at pelo banco.
    const renamed = await asApp(raw.a, async () => {
      await app.query("UPDATE fin_categories SET name = 'Aluguel e condomínio' WHERE id = $1", [defaultCategoryId(raw.a, 'aluguel')]);
      return app.query<{ search_text: string; touched: boolean }>(
        'SELECT search_text, updated_at > created_at AS touched FROM fin_categories WHERE id = $1', [defaultCategoryId(raw.a, 'aluguel')],
      );
    });
    expect(renamed.rows[0]).toEqual({ search_text: 'aluguel e condominio', touched: true });
  });

  it('privilégio mínimo: o app não apaga nem trunca; os outros papéis de execução não alcançam as tabelas', async () => {
    for (const table of ['fin_categories', 'fin_cost_centers', 'fin_bank_accounts', 'fin_settings']) {
      expect((await errorOf(asApp(raw.a, () => app.query(`DELETE FROM ${table}`)))).code, table).toBe('42501');
      expect((await errorOf(asApp(raw.a, () => app.query(`TRUNCATE ${table}`)))).code, table).toBe('42501');
      const { rows } = await admin.query<{ scheduler: boolean; rotation: boolean; omni: boolean }>(
        `SELECT has_table_privilege('dz23_scheduler', $1, 'SELECT') AS scheduler, has_table_privilege('dz23_rotation_verifier', $1, 'SELECT') AS rotation,
                has_table_privilege('dz23_omnichannel_worker', $1, 'SELECT') AS omni`, [`public.${table}`],
      );
      expect(rows[0], table).toEqual({ scheduler: false, rotation: false, omni: false });
    }
    const keys = await errorOf(asApp(raw.a, () => app.query('UPDATE fin_bank_accounts SET company_id = $1 WHERE id = $2', [raw.b.companyId, defaultBankAccountId(raw.a)])));
    expect(keys.code).toBe('42501');
  });

  it('empresa nova por "adicionar empresa" e pelo provisionamento da assinatura já nasce com os padrões do financeiro', async () => {
    const additional = new DrizzleAdditionalCompanyRepository(database);
    const created = await additional.create({
      tenantId: tenants.a, ownerUserId: owner, slug: `f3b1-nova-${randomUUID()}`, name: 'Empresa nova B1', legalName: 'Empresa nova B1 Ltda',
      tradeName: null, cnpj: null, cnpjKey: null, businessBranch: null, businessSubtype: null, branchSource: null, businessType: 'servicos', details: {},
    }, async () => undefined);
    expect(created.created).toBe(true);
    const viaBilling = await new DrizzleBillingProvisioningRepository(database).createCompany({ tenantId: tenants.a, slug: `f3b1-billing-${randomUUID()}`, name: 'Empresa da assinatura B1' });
    for (const companyId of [created.companyId, viaBilling.id]) {
      const scope = { tenantId: tenants.a, companyId };
      const { rows } = await admin.query<{ categories: string; accounts: string; settings: string }>(
        `SELECT (SELECT count(*) FROM fin_categories WHERE company_id = $1) AS categories,
                (SELECT count(*) FROM fin_bank_accounts WHERE company_id = $1 AND is_default AND id = $2) AS accounts,
                (SELECT count(*) FROM fin_settings WHERE company_id = $1) AS settings`, [companyId, defaultBankAccountId(scope)],
      );
      expect(rows[0], companyId).toEqual({ categories: '22', accounts: '1', settings: '1' });
    }
  });
});
