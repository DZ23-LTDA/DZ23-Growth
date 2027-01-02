import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeResolver, outcome, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * FIX-CODEX-O6 no Postgres real (banco descartável, todas as migrações até a 20261210001330):
 *   C9: a obrigação de devolver a cota nasce na MESMA transação que leva a nota a erro_envio (envio que não saiu e "não
 *       encontrado" da reconsulta), com RLS da empresa e uma por consumo; billing fora do ar depois do commit → a rotina
 *       devolve depois, uma vez só; o app não apaga a obrigação.
 *   C1: a reconsulta dentro do prazo da reserva não pergunta nem grava nada.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyId = randomUUID();
const otherTenantId = randomUUID();
const otherCompanyId = randomUUID();

describeWithDatabase('FIX-CODEX-O6: obrigação de devolver a cota e reserva em voo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let establishmentId: string;
  let now = new Date();
  const clock = { now: () => new Date(now.getTime()) };
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const quota = {
    failures: 0, refunded: 0,
    async assertAvailable() { /* sempre há cota no teste */ },
    async consume() { /* conta só a devolução */ },
    async refund() {
      if (quota.failures > 0) {
        quota.failures -= 1;
        throw Object.assign(new Error('billing fora do ar (SINTETICO)'), { code: 'BILLING_UNAVAILABLE' });
      }
      quota.refunded += 1;
    },
  };
  let issuance: FiscalIssuanceService;
  const actor: FiscalActorContext = { tenantId, companyId, actorId: 'dono-fix-o6', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  let sequence = 0;
  const issue = () => issuance.issue(actor, {
    origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `fix-o6-${++sequence}-SINTETICO`,
  });
  const refunds = async (documentId: string) => (await admin.query<{ reason: string; attempts: number; refunded: boolean; last_error_code: string | null }>(
    'SELECT reason, attempts, refunded_at IS NOT NULL AS refunded, last_error_code FROM fiscal_quota_refunds WHERE document_id = $1 ORDER BY created_at', [documentId])).rows;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    for (const [tenant, company, label] of [[tenantId, companyId, 'A'], [otherTenantId, otherCompanyId, 'B']] as const) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [tenant, `tenant-fix-o6-${tenant}`, `Inquilino SINTETICO FIX-O6 ${label}`]);
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [company, tenant, `company-fix-o6-${company}`, `Empresa SINTETICA FIX-O6 ${label}`]);
    }
    const row = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Estabelecimento SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-o6') RETURNING id::text AS id`,
      [tenantId, companyId]);
    establishmentId = row.rows[0]!.id;
    issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota, clock, requestVault: syntheticRequestVault(),
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      const tables = ['fiscal_quota_refunds', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY ($1::uuid[])`, [[tenantId, otherTenantId]]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = ANY ($1::uuid[])', [[tenantId, otherTenantId]]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = ANY ($1::uuid[])', [[tenantId, otherTenantId]]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = ANY ($1::uuid[])', [[tenantId, otherTenantId]]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  it('C9: envio que não saiu grava a obrigação na transação; billing fora do ar → a rotina devolve depois, uma vez só', async () => {
    now = new Date();
    quota.failures = 1;
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const { document } = await issue();
    expect(document.status).toBe('erro_envio');
    expect(await refunds(document.id)).toEqual([{ reason: 'nao_enviada', attempts: 1, refunded: false, last_error_code: 'BILLING_UNAVAILABLE' }]);
    const before = quota.refunded;
    now = new Date(now.getTime() + 20 * 60_000);
    await issuance.recheckDue({ tenantId, companyId }, { audit: async () => undefined });
    expect(quota.refunded).toBe(before + 1);
    now = new Date(now.getTime() + 20 * 60_000);
    await issuance.recheckDue({ tenantId, companyId }, { audit: async () => undefined });
    expect(quota.refunded).toBe(before + 1);
    expect(await refunds(document.id)).toMatchObject([{ reason: 'nao_enviada', refunded: true, last_error_code: null }]);
    // Achado 9 (Codex, TRADUTOR-2): quem gravou a obrigação (o ator que levou a nota a erro_envio) e quem a cumpriu (a rotina).
    expect((await admin.query('SELECT created_by, updated_by, updated_at >= created_at AS ordered FROM fiscal_quota_refunds WHERE document_id = $1', [document.id])).rows)
      .toEqual([{ created_by: 'dono-fix-o6', updated_by: 'sistema:reconsulta-fiscal', ordered: true }]);
  });

  it('C9: "não encontrado" da reconsulta grava a obrigação (nao_localizada) junto com o erro_envio', async () => {
    now = new Date();
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await issue();
    expect(document.status).toBe('situacao_incerta');
    provider.consultScript = () => outcome('erro_envio', {
      providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O envio não chegou (SINTETICO).' },
    });
    expect((await issuance.refresh(actor, document.id)).status).toBe('erro_envio');
    expect(await refunds(document.id)).toMatchObject([{ reason: 'nao_localizada', refunded: true }]);
    expect((await admin.query('SELECT created_by, updated_by FROM fiscal_quota_refunds WHERE document_id = $1', [document.id])).rows)
      .toEqual([{ created_by: 'dono-fix-o6', updated_by: 'dono-fix-o6' }]);
  });

  it('C9: RLS da empresa, uma por consumo e sem DELETE para o app', async () => {
    const [stored] = (await admin.query<{ document_id: string; consumption_key: string }>(
      'SELECT document_id::text AS document_id, consumption_key FROM fiscal_quota_refunds WHERE tenant_id = $1 LIMIT 1', [tenantId])).rows;
    const duplicate = await admin.query(
      `INSERT INTO fiscal_quota_refunds (tenant_id, company_id, document_id, consumption_key, reason, attempts, next_attempt_at, created_at, created_by, updated_at)
       VALUES ($1, $2, $3, $4, 'nao_enviada', 0, now(), now(), 'teste:fix-o6', now())`, [tenantId, companyId, stored!.document_id, stored!.consumption_key],
    ).then(() => null, (error: { code?: string }) => error.code);
    expect(duplicate).toBe('23505');
    const fromOther = await database.withTenantScope({ tenantId: otherTenantId, companyId: otherCompanyId }, async (tx) =>
      (await (tx as unknown as { execute(query: unknown): Promise<{ rows: unknown[] }> }).execute(
        sql`SELECT count(*)::int AS total FROM public.fiscal_quota_refunds`)).rows[0]);
    expect(fromOther).toEqual({ total: 0 });
    const grants = await admin.query<{ delete: boolean }>("SELECT has_table_privilege('dz23_app', 'public.fiscal_quota_refunds', 'DELETE') AS delete");
    expect(grants.rows[0]!.delete).toBe(false);
  });

  it('C1: reserva em voo — a reconsulta dentro do prazo da reserva não pergunta nem grava', async () => {
    now = new Date();
    provider.issueScript = () => outcome('enviando');
    const { document } = await issue();
    const consulted = provider.consulted.length;
    const version = async () => (await admin.query<{ row_version: number }>('SELECT row_version FROM fiscal_documents WHERE id = $1', [document.id])).rows[0]!.row_version;
    const before = await version();
    provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404 });
    expect((await issuance.refresh(actor, document.id)).status).toBe('enviando');
    expect(provider.consulted.length).toBe(consulted);
    expect(await version()).toBe(before);
  });
});
