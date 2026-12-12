import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CompaniesService, CompanyRepositoryFactory } from '../api/src/companies/index.js';
import { CompanySettingsRepository, CompanySettingsService } from '../api/src/companies/settings/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresFiscalBranchReader } from '../api/src/fiscal/catalog/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { BRANCH_SUBTYPES } from '../shared/src/business-branch.js';
import { suggestBranchFromCnae } from '../shared/src/business-branch.js';
import { modelsForBranch } from '../shared/src/fiscal-document-models.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-M7 no Postgres real (banco descartável dz23_f4_m7, migrações até a 20261210000615):
 *   - o serviço grava os quatro subtipos fiscais novos, cada um no seu ramo, e o leitor do catálogo os lê de volta;
 *   - a CHECK continua recusando subtipo de outro ramo, subtipo em "misto" e subtipo sem ramo;
 *   - todo subtipo de BRANCH_SUBTYPES (a tabela do código) é aceito pelo banco no seu ramo e recusado nos outros;
 *   - o down/ recusa com empresa que já usa um subtipo novo e, sem uso, devolve a CHECK da F1-FIX1.
 * Dados SINTETICOS (inquilino e empresas só do teste).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const company = randomUUID();
const otherCompany = randomUUID();
const actorId = randomUUID();
const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261210000615_f4_subtipos_de_ramo.sql', import.meta.url), 'utf8');

type PgError = { code?: string; constraint?: string; message?: string };
const systemContext = () => createTenantContext({
  identity: { tenantId }, scope: 'tenant', source: 'system_operation', systemOperation: true, policy: { allowSystemOperation: true },
});

describeWithDatabase('F4-M7: subtipos fiscais de ramo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: CompanySettingsService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-M7', 'active')", [tenantId, `tenant-f4m7-${tenantId}`]);
    for (const id of [company, otherCompany]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-M7', 'active')", [id, tenantId, `company-f4m7-${id}`]);
    }
    const config = ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' }));
    database = new DatabaseService(config);
    service = new CompanySettingsService(new CompanySettingsRepository(database), new CompaniesService(new CompanyRepositoryFactory(config, database)));
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown?.().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try { await promise; } catch (error) { return error as PgError; }
    return { code: 'NO_ERROR' };
  }

  const setRaw = (set: string) => admin.query(`UPDATE company_settings SET ${set} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, company]);

  it('o serviço grava cada subtipo fiscal no ramo certo e o leitor do catálogo lê de volta o ramo e os modelos', async () => {
    const reader = postgresFiscalBranchReader(database);
    expect(await reader.current({ tenantId, companyId: company })).toEqual({ branch: null, subtype: null });
    const cases = [
      ['servicos', 'transporte_carga', ['cte', 'mdfe']],
      ['servicos', 'transporte_passageiros', ['cteos']],
      ['servicos', 'telecom', ['nfcom']],
      ['industria', 'gas_canalizado', ['nfgas']],
    ] as const;
    for (const [branch, subtype, primary] of cases) {
      const saved = await service.update(systemContext(), { tenantId, companyId: company, actorId, patch: { businessBranch: branch, businessSubtype: subtype, branchSource: 'cnae' } });
      expect(saved, subtype).toMatchObject({ businessBranch: branch, businessSubtype: subtype, branchSource: 'cnae' });
      const read = await reader.current({ tenantId, companyId: company });
      expect(read).toEqual({ branch, subtype });
      expect(modelsForBranch(read.branch, read.subtype).primary).toEqual(primary);
    }
  });

  it('o ramo sugerido pelo CNAE de cada subtipo novo cabe na CHECK do banco', async () => {
    for (const cnae of ['4930202', '4922101', '6110801', '3520401']) {
      const suggestion = suggestBranchFromCnae(cnae)!;
      expect(suggestion.subtype, cnae).not.toBeNull();
      await setRaw(`business_branch = '${suggestion.branch}', business_subtype = '${suggestion.subtype}'`);
    }
  });

  it('todo subtipo da tabela do código é aceito no seu ramo e recusado em qualquer outro (23514)', async () => {
    for (const [branch, subtypes] of Object.entries(BRANCH_SUBTYPES)) {
      for (const subtype of subtypes) {
        await setRaw(`business_branch = '${branch}', business_subtype = '${subtype}'`);
        for (const other of Object.keys(BRANCH_SUBTYPES).filter((name) => name !== branch)) {
          expect(await errorOf(setRaw(`business_branch = '${other}', business_subtype = '${subtype}'`)), `${subtype} em ${other}`)
            .toMatchObject({ code: '23514', constraint: 'company_settings_business_subtype_check' });
        }
      }
    }
    expect(await errorOf(setRaw("business_branch = 'misto', business_subtype = 'telecom'"))).toMatchObject({ code: '23514' });
    expect(await errorOf(setRaw('business_branch = NULL, business_subtype = \'telecom\''))).toMatchObject({ code: '23514' });
    expect(await errorOf(setRaw("business_branch = 'servicos', business_subtype = 'transporte_aereo'"))).toMatchObject({ code: '23514' });
  });

  it('a definição da CHECK no banco é a mesma tabela do código', async () => {
    const { rows } = await admin.query<{ def: string }>(`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'public.company_settings'::regclass AND conname = 'company_settings_business_subtype_check'`);
    expect(rows).toHaveLength(1);
    for (const [branch, subtypes] of Object.entries(BRANCH_SUBTYPES)) {
      for (const subtype of subtypes) expect(rows[0]!.def, `${branch}: ${subtype}`).toContain(`'${subtype}'`);
    }
    expect(rows[0]!.def).toContain('business_branch IS NOT NULL');
  });

  it('a empresa B não lê o ramo da empresa A pelo leitor do catálogo (RLS por empresa)', async () => {
    await setRaw("business_branch = 'servicos', business_subtype = 'telecom'");
    const reader = postgresFiscalBranchReader(database);
    expect(await reader.current({ tenantId, companyId: company })).toEqual({ branch: 'servicos', subtype: 'telecom' });
    expect(await reader.current({ tenantId, companyId: otherCompany })).toEqual({ branch: null, subtype: null });
  });

  it('down/ recusa com empresa usando subtipo novo; sem uso, devolve a CHECK antiga (e volta ao estado de antes)', async () => {
    await setRaw("business_branch = 'servicos', business_subtype = 'telecom'");
    await admin.query('BEGIN');
    const refused = await errorOf(admin.query(down));
    await admin.query('ROLLBACK');
    expect(refused.message ?? '').toContain('DZ23_F4_SUBTIPOS_IN_USE');

    await setRaw("business_branch = 'servicos', business_subtype = 'servicos_gerais'");
    await admin.query('BEGIN');
    try {
      await admin.query(down);
      expect(await errorOf(setRaw("business_branch = 'servicos', business_subtype = 'telecom'"))).toMatchObject({ code: '23514' });
    } finally {
      await admin.query('ROLLBACK');
    }
    // Depois do ROLLBACK a CHECK nova está de volta.
    await setRaw("business_branch = 'servicos', business_subtype = 'telecom'");
  });
});
