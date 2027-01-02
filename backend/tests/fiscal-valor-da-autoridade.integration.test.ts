import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresAuthorityDivergences } from '../api/src/fiscal/alerts/authority-divergences.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalActorContext, FiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-102 no Postgres real, como dz23_app: a diferença é gravada na autorização (pela reconsulta), aparece no sino só da própria empresa e do
 * dono da operação, sai dele depois de conferida, e o banco não aceita mudar valor, apagar nem desfazer a conferência. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TABLES = ['fiscal_authority_divergences', 'fiscal_document_events', 'fiscal_audit_events', 'fiscal_documents', 'fiscal_tax_calculations'];

describeWithDatabase('F4-102: valor da autoridade na nota (PostgreSQL)', () => {
  const tenantId = randomUUID();
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let companyA = '';
  let companyB = '';
  let establishmentId = '';

  async function company(cnpj: string): Promise<[string, string]> {
    const id = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-102', 'active')", [id, tenantId, `company-f4102-${id}`]);
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-102') RETURNING id::text AS id`, [tenantId, id, cnpj]);
    return [id, rows[0]!.id];
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-102', 'active')", [tenantId, `tenant-f4102-${tenantId}`]);
    [companyA, establishmentId] = await company('12345678000195');
    [companyB] = await company('11222333000181');
  });

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      for (const table of ['company_establishments', 'companies']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
      await admin.query('COMMIT');
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
      await database?.shutdown();
      await admin.end();
    }
  });

  it('grava, avisa, confere uma vez, e nada na nota muda', async () => {
    const base = fakeComposer();
    const composer: FiscalDocumentComposer = {
      async compose(tx, input) {
        const composed = await base.compose(tx, input);
        return { ...composed, calculation: { ...composed.calculation, totalCents: 3_000, result: {
          items: [{ itemId: '1', taxes: [{ taxKind: 'iss', cst: null, baseCents: 150_000, ratePpm: 20_000, amountCents: 3_000, ruleId: 'regra-sintetico', ruleVersion: 1, informative: false, withheld: false }] }],
          totals: { iss: { amountCents: 3_000 } } } } } as typeof composed;
      },
    };
    // A operação do teste é de 10/12/2026: o relógio fica no mesmo dia.
    const now = () => new Date('2026-12-10T15:00:00.000Z');
    const provider = new FakeFiscalProvider();
    provider.issueScript = () => outcome('processando');
    provider.consultScript = () => outcome('autorizada', { number: '77', verificationCode: 'ABCD-SINTETICO', authorizedAt: now().toISOString(),
      raw: { estado: 'autorizado', ambiente: 'simulacao', apurado_pela_autoridade: { vBC_cents: 150_000, vISSQN_cents: 3_002, vLiq_cents: 9_998 } } });
    const service = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock: { now }, requestVault: syntheticRequestVault(),
    });
    const scope = { tenantId, companyId: companyA };
    const ctx = (actorId: string): FiscalActorContext => ({ ...scope, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    const { document } = await service.issue(ctx('financeiro-1'), {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfse', establishmentId, previewHash: base.previewHash(), idempotencyKey: `chave-f4102-${randomUUID()}`,
    });
    await service.refresh(ctx('financeiro-1'), document.id);
    const note = await service.get(ctx('financeiro-1'), document.id);
    expect(note).toMatchObject({ status: 'autorizada', totals: document.totals, authorityDivergences: [
      { field: 'vISSQN', dz23Cents: 3_000, authorityCents: 3_002, reviewedAt: null }, { field: 'vLiq', dz23Cents: 10_000, authorityCents: 9_998, reviewedAt: null }] });
    expect(note.timeline.filter((event) => event.errorCode === 'FISCAL_AUTHORITY_VALUE_DIFFERS')).toHaveLength(1);

    const bell = postgresAuthorityDivergences(database);
    expect(await bell.list(scope, { limit: 5 })).toMatchObject({ count: 1, items: [{ documentId: document.id, type: 'nfse', number: '77', environment: 'simulacao' }] });
    expect((await bell.list(scope, { limit: 5, owner: 'outra-pessoa' })).count).toBe(0);
    expect((await bell.list({ tenantId, companyId: companyB }, { limit: 5 })).count).toBe(0);

    const asApp = (statement: string) => database.withTenantScope(scope, async (tx) => (await (tx as unknown as { execute(q: string): Promise<{ rowCount: number | null }> }).execute(statement)).rowCount);
    await expect(asApp('UPDATE public.fiscal_authority_divergences SET authority_cents = 1')).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(asApp('DELETE FROM public.fiscal_authority_divergences')).rejects.toMatchObject({ cause: { code: '42501' } });

    const reviewed = await service.reviewAuthorityDivergences(ctx('contador-1'), document.id);
    expect(reviewed).toMatchObject([{ reviewedBy: 'contador-1' }, { reviewedBy: 'contador-1' }]);
    for (const [field, accepted] of [['vCBS', true], ['vIBSTot', true], ['vTotNF', true], ['outro', false]] as const) {
      const insert = admin.query('INSERT INTO public.fiscal_authority_divergences (tenant_id, company_id, document_id, field, dz23_cents, authority_cents) VALUES ($1, $2, $3, $4, 1, 2)', [tenantId, companyA, document.id, field]);
      if (accepted) await insert; else await expect(insert).rejects.toMatchObject({ code: '23514' });
    }
    await admin.query("DELETE FROM public.fiscal_authority_divergences WHERE document_id = $1 AND reviewed_at IS NULL", [document.id]);
    expect(await service.reviewAuthorityDivergences(ctx('financeiro-1'), document.id)).toEqual(reviewed);
    expect(await asApp("UPDATE public.fiscal_authority_divergences SET reviewed_at = pg_catalog.now(), reviewed_by = 'outra'")).toBe(0);
    expect((await bell.list(scope, { limit: 5 })).count).toBe(0);
  });
});
