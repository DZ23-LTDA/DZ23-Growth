import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/ledger.repository.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { NewAllocation, NewDocument, NewInstallment } from '../api/src/finance/ledger/ledger.types.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-C4 no Postgres real (banco descartável dz23_f3_c4), como dz23_app (RLS): "pessoa em uso" pelo RAZÃO,
 * na API (DrizzlePartiesRepository.isReferenced) e na guarda do banco (party_delete_guard, migração 001480):
 *   - pessoa com título do razão (a pagar) está em uso: a exclusão direta no banco → PARTY_IN_USE (23503);
 *   - título cancelado continua prendendo a pessoa (o título fica no razão, com trilha e guarda fiscal);
 *   - pessoa só com o registro ANTIGO do financeiro (JSON de workspace_records) não está mais em uso;
 *   - título de demonstração (legacy_source = 'demo') não prende a pessoa;
 *   - a empresa B não enxerga o título da A (RLS): pessoa da B sem título sai normalmente.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const actor = 'usuario-c4';

/** Lança o título marcando `legacy_source = 'demo'` (como a demonstração marcaria). */
class DemoMarkingLedger extends DrizzleFinanceLedgerRepository {
  override insertDocument(tx: DatabaseTransaction, scope: FinanceScope, doc: NewDocument, allocations: NewAllocation[], installments: NewInstallment[]): Promise<void> {
    return super.insertDocument(tx, scope, { ...doc, legacySource: 'demo' }, allocations, installments.map((row) => ({ ...row, legacySource: 'demo' })));
  }
}

describeWithDatabase('F3-C4: pessoa em uso pelo razão (API e guarda do banco)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const system: FinanceActor = { actorId: actor, access: 'system', via: 'api' };

  async function party(companyId: string, name: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], $4, $5, $5, $5)`, [id, tenantId, companyId, name, actor]);
    return id;
  }

  async function title(partyId: string, key: string, options: { demo?: boolean } = {}) {
    const deps = postgresFinanceLedgerDeps({ audit: async () => undefined });
    const service = new FinanceLedgerService(options.demo ? { ...deps, ledger: new DemoMarkingLedger() } : deps);
    return database.withTenantScope(scopeA, (tx) => service.createDocument(tx, system, scopeA, {
      direction: 'pagar', partyId, description: `Título ${key}`, competenceDate: '2027-03-01', origin: 'manual', ownerId: actor,
      allocations: [{ categoryId: defaultCategoryId(scopeA, 'aluguel'), amountCents: 5_000 }],
      installments: [{ dueDate: '2027-03-10', amountCents: 5_000 }], idempotencyKey: `c4-em-uso-${key}-${tenantId}`,
    }));
  }

  /** Exclusão lógica direta no banco, como o app (sem a conferência da API). */
  async function deleteDirect(scope: { tenantId: string; companyId: string }, id: string): Promise<{ code?: string; message?: string } | 'ok'> {
    try {
      await database.withTenantScope(scope, (tx) => tx.execute(sql`
        UPDATE public.parties SET deleted_at = now() WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid`));
      return 'ok';
    } catch (error) {
      let current = error as { code?: string; message?: string; cause?: unknown } | undefined;
      for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return { code: current.code, message: current.message };
        current = current.cause as typeof current;
      }
      throw error;
    }
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino C4 em uso', 'active')", [tenantId, `c4-uso-${tenantId}`]);
    await admin.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'A', 'active'), ($2, $3, $5, 'B', 'active')`,
      [companyA, companyB, tenantId, `c4-uso-a-${companyA}`, `c4-uso-b-${companyB}`]);
    for (const scope of [scopeA, scopeB]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('pessoa com título do razão está em uso: API e guarda do banco (PARTY_IN_USE); título cancelado continua prendendo', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const person = await party(companyA, 'Fornecedor com título');
    const created = await title(person, 'aberto');
    expect(await parties.isReferenced(scopeA, person)).toBe(true);
    expect(await database.withTenantScope(scopeA, (tx) => parties.isReferenced(scopeA, person, tx))).toBe(true);
    expect(await deleteDirect(scopeA, person)).toMatchObject({ code: '23503', message: 'PARTY_IN_USE' });
    await expect(database.withTenantScope(scopeA, (tx) => parties.softDelete(tx, scopeA, person, actor))).rejects.toMatchObject({ code: 'PARTY_IN_USE' });

    const service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await database.withTenantScope(scopeA, (tx) => service.cancelInstallments(tx, system, scopeA, { installmentIds: [created.installments[0]!.id], reason: 'Lançado errado' }));
    expect(await parties.isReferenced(scopeA, person)).toBe(true);
    expect(await deleteDirect(scopeA, person)).toMatchObject({ code: '23503', message: 'PARTY_IN_USE' });
  });

  it('pessoa só com o registro antigo do financeiro (JSON) não está mais em uso; título de demonstração também não prende', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const legacyOnly = await party(companyA, 'Fornecedor só do JSON antigo');
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
    [randomUUID(), tenantId, companyA, JSON.stringify({ direction: 'pagar', partyId: legacyOnly, amount: 50, description: 'Título antigo' }), actor]);
    expect(await parties.isReferenced(scopeA, legacyOnly)).toBe(false);
    expect(await deleteDirect(scopeA, legacyOnly)).toBe('ok');

    const demoOnly = await party(companyA, 'Fornecedor de demonstração');
    await title(demoOnly, 'demo', { demo: true });
    expect((await admin.query('SELECT legacy_source FROM public.fin_documents WHERE party_id = $1', [demoOnly])).rows).toEqual([{ legacy_source: 'demo' }]);
    expect(await deleteDirect(scopeA, demoOnly)).toBe('ok');
  });

  it('a empresa B não enxerga o título da A: a pessoa da B sem título sai; a da A continua presa', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const inA = await party(companyA, 'Fornecedor da A');
    await title(inA, 'da-a');
    const inB = await party(companyB, 'Fornecedor da B');
    expect(await parties.isReferenced(scopeB, inB)).toBe(false);
    expect(await parties.isReferenced(scopeB, inA)).toBe(false);
    expect(await deleteDirect(scopeB, inB)).toBe('ok');
    expect(await deleteDirect(scopeA, inA)).toMatchObject({ code: '23503', message: 'PARTY_IN_USE' });
  });
});
