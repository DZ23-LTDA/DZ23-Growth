import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CompanySettingsRepository } from '../api/src/companies/settings/company-settings.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F3-FIX10 item 8 no PostgreSQL (dz23_app, RLS por empresa): company_settings.menu_pinned grava e lê pelo repositório;
 * empresa sem gravação lê []; outra empresa do mesmo inquilino não vê nem muda a escolha.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();

describeWithDatabase('F3-FIX10: menu fixado da empresa no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  async function company(): Promise<{ tenantId: string; companyId: string }> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-FIX10', 'active')",
      [scope.companyId, scope.tenantId, `company-f3fix10-${scope.companyId}`]);
    return scope;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX10', 'active')", [tenantId, `tenant-f3fix10-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('grava e lê menuPinned; padrão []; a outra empresa não vê', async () => {
    const a = await company();
    const b = await company();
    const repository = new CompanySettingsRepository(database);
    const saved = await repository.upsert({ ...a, actorId: 'dono-fix10', patch: { tradeName: 'Loja A', menuPinned: ['bancos', 'conciliacao'] } });
    expect(saved.menuPinned).toEqual(['bancos', 'conciliacao']);
    expect((await repository.get(a))?.menuPinned).toEqual(['bancos', 'conciliacao']);
    await repository.upsert({ ...b, actorId: 'dono-fix10', patch: { tradeName: 'Loja B' } });
    expect((await repository.get(b))?.menuPinned).toEqual([]);
    const raw = await admin.query('SELECT company_id, menu_pinned FROM company_settings WHERE tenant_id = $1 ORDER BY company_id', [tenantId]);
    expect(raw.rows.find((row) => row.company_id === a.companyId)?.menu_pinned).toEqual(['bancos', 'conciliacao']);
    await repository.upsert({ ...a, actorId: 'dono-fix10', patch: { menuPinned: [] } });
    expect((await repository.get(a))?.menuPinned).toEqual([]);
  });
});
