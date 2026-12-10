import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * F3-C4: o tipo "Título" da busca lê o RAZÃO (`fin_documents.search_text`), com a visibilidade da API de
 * títulos (B5), no Postgres real como dz23_app (RLS), no banco descartável dz23_f3_c4:
 *   - "aluguel" acha o título a pagar do aluguel para o financeiro e o dono, e NÃO para o vendedor
 *     (vendedor não vê contas a pagar);
 *   - o vendedor ("só os seus" em contas a receber) acha o título a receber dele e não o do colega;
 *   - perfil restrito a um centro de custo não acha título rateado com outro centro;
 *   - o registro antigo de `workspace_records` (recurso do financeiro antigo) com o mesmo termo nunca aparece;
 *   - a empresa B nunca recebe título da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();

const users = {
  dono: `u-dono-${run}`,
  financeiro: `u-fin-${run}`,
  vendedor: `u-vendedor-${run}`,
  colega: `u-colega-${run}`,
  centro: `u-centro-${run}`,
  donoB: `u-dono-b-${run}`,
};

function accessFor(key: PresetProfileKey, options: { grants?: AccessGrant[]; costCenterIds?: string[] | 'all' } = {}): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`,
    profileName: preset.name,
    isOwner: preset.isOwner,
    grants: options.grants ?? preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: options.costCenterIds ?? 'all' },
  };
}

const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();

describeWithDatabase('F3-C4: busca de títulos no razão, no banco real com RLS', () => {
  let admin: Pool;
  let database: DatabaseService;
  let search: SearchService;
  const id: Record<string, string> = {};
  const centers: Record<string, string> = {};

  const access: SearchAccessPort = {
    async effectiveFor({ companyId, userId }) {
      const table: Record<string, EffectiveAccess> = {
        [`${companyA}/${users.dono}`]: accessFor('dono'),
        [`${companyA}/${users.financeiro}`]: accessFor('financeiro'),
        [`${companyA}/${users.vendedor}`]: accessFor('vendedor'),
        [`${companyA}/${users.centro}`]: accessFor('financeiro', { costCenterIds: [centers.comercial!] }),
        [`${companyB}/${users.donoB}`]: accessFor('dono'),
      };
      return table[`${companyId}/${userId}`] ?? null;
    },
  };

  const searchAs = (companyId: string, actorId: string, query: string) => search.search({
    tenantId, companyId, actorId, query, businessUnitIds: [], types: ['finance'],
  });

  beforeAll(async () => {
    admin = new Pool({ connectionString: migrationUrl, max: 2 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    search = new SearchService({ repository: new PostgresSearchRepository(database), access, phase: 'F3' });

    await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `c4-${run}`, 'Inquilino C4', 'active']);
    await admin.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'Empresa A C4', 'active'), ($2, $3, $5, 'Empresa B C4', 'active')`,
      [companyA, companyB, tenantId, `c4-a-${run}`, `c4-b-${run}`],
    );
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const setup = new DrizzleFinanceSetupRepository();
    const system: FinanceActor = { actorId: users.dono, access: 'system', via: 'api' };
    for (const companyId of [companyA, companyB]) {
      const scope = { tenantId, companyId };
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    }
    const scopeA = { tenantId, companyId: companyA };
    centers.comercial = (await database.withTenantScope(scopeA, (tx) => setup.saveCostCenter(tx, scopeA, { name: `Comercial ${run}` }, users.dono))).id;
    centers.operacoes = (await database.withTenantScope(scopeA, (tx) => setup.saveCostCenter(tx, scopeA, { name: `Operações ${run}` }, users.dono))).id;

    const title = async (key: string, companyId: string, input: { direction: 'receber' | 'pagar'; description: string; ownerId: string; category: string; centers: string[] }) => {
      const scope = { tenantId, companyId };
      const total = 30_000 * input.centers.length || 30_000;
      const view = await database.withTenantScope(scope, (tx) => ledger.createDocument(tx, system, scope, {
        direction: input.direction, description: input.description, competenceDate: '2027-03-01', origin: 'manual', ownerId: input.ownerId,
        allocations: input.centers.length === 0
          ? [{ categoryId: defaultCategoryId(scope, input.category), amountCents: total }]
          : input.centers.map((center) => ({ categoryId: defaultCategoryId(scope, input.category), costCenterId: center, amountCents: 30_000 })),
        installments: [{ dueDate: '2027-03-10', amountCents: total }],
        idempotencyKey: `c4-busca-${key}-${run}`,
      }));
      id[key] = view.document.id;
    };
    await title('aluguel', companyA, { direction: 'pagar', description: 'Aluguel da loja de março', ownerId: users.dono, category: 'aluguel', centers: [] });
    await title('proprio', companyA, { direction: 'receber', description: 'Consultoria aluguel de equipamento (vendedor)', ownerId: users.vendedor, category: 'servicos', centers: [] });
    await title('colega', companyA, { direction: 'receber', description: 'Consultoria aluguel de equipamento (colega)', ownerId: users.colega, category: 'servicos', centers: [] });
    await title('comercial', companyA, { direction: 'receber', description: 'Aluguel de sala comercial', ownerId: users.dono, category: 'servicos', centers: [centers.comercial] });
    await title('rateado', companyA, { direction: 'receber', description: 'Aluguel de galpão rateado', ownerId: users.dono, category: 'servicos', centers: [centers.comercial, centers.operacoes] });
    await title('aluguelB', companyB, { direction: 'pagar', description: 'Aluguel segredo da empresa B', ownerId: users.donoB, category: 'aluguel', centers: [] });

    // Registro do financeiro ANTIGO (workspace_records) com o mesmo termo: nunca pode voltar na busca.
    id.antigo = randomUUID();
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
      [id.antigo, tenantId, companyA, JSON.stringify({ description: 'Aluguel antigo do JSON', direction: 'pagar', amount: 10, dueDate: '2027-03-10', __migratedTo: 'fin_installments' }), users.dono],
    );
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin?.end();
  });

  it('"aluguel": o financeiro e o dono acham os títulos (a receber e a pagar) do razão, nunca o registro antigo', async () => {
    for (const actor of [users.financeiro, users.dono]) {
      const found = (await searchAs(companyA, actor, 'aluguel')).results;
      expect(ids(found), actor).toEqual([id.aluguel, id.proprio, id.colega, id.comercial, id.rateado].sort());
      expect(found.every((result) => result.type === 'finance')).toBe(true);
      expect(found.map((result) => result.id)).not.toContain(id.antigo);
    }
    const rent = (await searchAs(companyA, users.financeiro, 'ALUGUEL DA LOJA')).results;
    expect(rent).toEqual([{ type: 'finance', id: id.aluguel, title: 'Aluguel da loja de março', subtitle: 'A pagar', href: `/dashboard/financeiro?registro=${id.aluguel}` }]);
  });

  it('"aluguel": o vendedor não acha o aluguel a pagar e só acha o título a receber dele (não o do colega)', async () => {
    const found = (await searchAs(companyA, users.vendedor, 'aluguel')).results;
    expect(ids(found)).toEqual([id.proprio]);
    expect(found[0]).toMatchObject({ subtitle: 'A receber' });
  });

  it('perfil restrito ao centro Comercial não acha título rateado com outro centro nem título sem centro', async () => {
    const found = (await searchAs(companyA, users.centro, 'aluguel')).results;
    expect(ids(found)).toEqual([id.comercial]);
  });

  it('a empresa B nunca recebe título da A (e a A nunca recebe o da B)', async () => {
    expect(ids((await searchAs(companyB, users.donoB, 'aluguel')).results)).toEqual([id.aluguelB]);
    expect((await searchAs(companyA, users.dono, 'segredo')).results).toEqual([]);
  });
});
