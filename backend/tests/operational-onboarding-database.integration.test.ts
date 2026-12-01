import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { billingOnboardingRequests } from '../api/src/billing/provisioning/provisioning.schema.js';
import { companySettings } from '../api/src/companies/settings/company-settings.schema.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { companies } from '../api/src/membership/repositories/membership.schema.js';
import {
  OperationalOnboardingRepository,
  operationalOnboardingAuditEvents,
  resolveBusinessNichePackage,
} from '../api/src/operational-onboarding/index.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';
import { validEnv } from './helpers/env.js';

import type { OperationalOnboardingInput } from '../api/src/operational-onboarding/index.js';

const databaseUrl = process.env.OPERATIONAL_ONBOARDING_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.OPERATIONAL_ONBOARDING_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['OPERATIONAL_ONBOARDING_DATABASE_INTEGRATION_URL', 'OPERATIONAL_ONBOARDING_MIGRATION_DATABASE_INTEGRATION_URL', { name: 'OPERATIONAL_ONBOARDING_DATABASE_ISOLATED', value: 'true' }]);

describeWithDatabase('OperationalOnboardingRepository PostgreSQL integration', () => {
  it('commits the restaurant package once, persists its receipt, and isolates another tenant', async () => {
    const database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    const now = new Date('2026-08-14T18:00:00.000Z');
    const repository = new OperationalOnboardingRepository(database, () => now);
    const scopeA = { tenantId: 'a1415000-0000-4000-8000-000000000001', companyId: 'a1415000-0000-4000-8000-000000000011' };
    const scopeB = { tenantId: 'b1415000-0000-4000-8000-000000000002', companyId: 'b1415000-0000-4000-8000-000000000022' };
    const onboardingA = 'a1415000-0000-4000-8000-000000000101';
    const onboardingB = 'b1415000-0000-4000-8000-000000000202';
    const actorId = 'a1415000-0000-4000-8000-000000000111';
    const input: OperationalOnboardingInput = {
      ...scopeA,
      actorId,
      requestId: `request-${randomUUID()}`,
      companyName: 'Comércio Integração',
      businessType: 'comercio',
      settings: {
        segment: 'Comércio',
        phone: '+5511999999999',
        businessHours: 'Seg-Sex 09:00-18:00',
      },
      requestedModules: ['CRM', 'Agenda', 'Financeiro', 'Estoque', 'PDV', 'Sofia IA'],
      wantsSofia: true,
      skill: 'Comércio',
      offeringDescription: 'Venda de produtos e entregas',
      teamSize: '6-20',
      channels: ['WhatsApp', 'Chat'],
      billingMethods: ['PIX', 'Cartão'],
      attendance: 'hibrido',
      hours: 'Seg-Sex 09:00-18:00',
    };

    try {
      await resetFixtures(fixtures, { scopeA, scopeB, onboardingA, onboardingB, actorId });
      await seedFixtures(fixtures, { scopeA, scopeB, onboardingA, onboardingB, actorId });
      const first = await repository.complete(input);
      expect(first).toMatchObject({
        completed: true,
        completedAt: now.toISOString(),
        onboardingRequired: false,
        activationStatus: 'channel_pending',
        nichePackage: {
          id: 'commerce',
          version: 2,
          variationName: 'Comércio',
        },
      });
      expect(first.activatedModules).toEqual(expect.arrayContaining([
        'crm', 'inventory', 'pos', 'whatsapp', 'finance', 'calendar', 'sofia-ai',
      ]));

      const persistedAfterFirst = await readPersistedState(database, scopeA, onboardingA);
      expect(persistedAfterFirst.company).toMatchObject({ name: input.companyName });
      expect(persistedAfterFirst.settings).toHaveLength(1);
      expect(persistedAfterFirst.onboarding).toMatchObject({
        profileOnboardingCompletedAt: now,
        profileOnboardingCompletedBy: actorId,
      });
      expect(persistedAfterFirst.audits).toHaveLength(1);
      expect(persistedAfterFirst.audits[0]).toMatchObject({
        action: 'onboarding.completed',
        activationStatus: 'channel_pending',
        businessType: 'comercio',
        activatedModules: first.activatedModules,
        nichePackage: first.nichePackage,
      });

      const moduleStates = persistedAfterFirst.records.filter(isModuleState);
      expect(moduleStates).toHaveLength(first.activatedModules.length);
      expect(moduleStates.map(moduleIdOf).sort()).toEqual([...first.activatedModules].sort());
      const sofiaState = moduleStates.find((row) => moduleIdOf(row) === 'sofia-ai');
      const sofiaSettings = objectValue(objectValue(sofiaState?.data).settings);
      const manifest = resolveBusinessNichePackage('comercio');
      expect(sofiaSettings).toMatchObject({
        configuredBy: 'onboarding',
        nicheIntelligence: [...manifest.intelligence],
      });

      const layout = persistedAfterFirst.records.find((row) => objectValue(row.data).recordType === 'workspace_layout');
      expect(objectValue(objectValue(objectValue(objectValue(layout?.data).layout).preferences).initialOnboarding)).toMatchObject({
        businessType: 'comercio',
        nichePackage: first.nichePackage,
        activationStatus: 'channel_pending',
      });

      const replay = await repository.complete(input);
      expect(replay).toEqual(first);
      const persistedAfterReplay = await readPersistedState(database, scopeA, onboardingA);
      expect(persistedAfterReplay.audits).toHaveLength(1);
      expect(persistedAfterReplay.records.filter(isModuleState)).toHaveLength(first.activatedModules.length);
      expect(persistedAfterReplay.records.filter((row) => objectValue(row.data).recordType === 'workspace_layout')).toHaveLength(1);

      const isolated = await readPersistedState(database, scopeB, onboardingB);
      expect(isolated.company).toMatchObject({ name: 'Untouched integration company' });
      expect(isolated.onboarding).toMatchObject({
        profileOnboardingCompletedAt: null,
        profileOnboardingCompletedBy: null,
      });
      expect(isolated.settings).toEqual([]);
      expect(isolated.records).toEqual([]);
      expect(isolated.audits).toEqual([]);

      await expect(repository.complete({ ...input, companyId: scopeB.companyId })).rejects.toMatchObject({
        code: 'OPERATIONAL_ONBOARDING_NOT_FOUND',
      });
    } finally {
      await database.shutdown();
      await resetFixtures(fixtures, { scopeA, scopeB, onboardingA, onboardingB, actorId });
      await fixtures.end();
    }
  }, 30_000);

  // F1-FIX5 item 2.7: a gravação de company_settings pelo onboarding entra na trilha, na MESMA
  // transação (o gancho recebe a transação); se a trilha falhar, nada do onboarding é gravado.
  it('FIX5: grava o evento das configurações da empresa na transação do onboarding; trilha falhando desfaz tudo', async () => {
    const database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    const now = new Date('2026-12-01T12:00:00.000Z');
    const repository = new OperationalOnboardingRepository(database, () => now);
    const ids = {
      scopeA: { tenantId: 'c1415000-0000-4000-8000-000000000001', companyId: 'c1415000-0000-4000-8000-000000000011' },
      scopeB: { tenantId: 'd1415000-0000-4000-8000-000000000002', companyId: 'd1415000-0000-4000-8000-000000000022' },
      onboardingA: 'c1415000-0000-4000-8000-000000000101',
      onboardingB: 'd1415000-0000-4000-8000-000000000202',
      actorId: 'c1415000-0000-4000-8000-000000000111',
    };
    const input: OperationalOnboardingInput = {
      ...ids.scopeA,
      actorId: ids.actorId,
      requestId: `request-${randomUUID()}`,
      companyName: 'Comércio FIX5',
      businessType: 'comercio',
      settings: { segment: 'Comércio', phone: '+5511988887777', businessHours: 'Seg-Sex 09:00-18:00' },
      requestedModules: ['CRM'],
      wantsSofia: false,
      skill: 'Comércio',
      offeringDescription: 'Venda',
      teamSize: '1-5',
      channels: ['Chat'],
      billingMethods: ['PIX'],
      attendance: 'presencial',
      hours: 'Seg-Sex 09:00-18:00',
    };
    try {
      await resetFixtures(fixtures, ids);
      await seedFixtures(fixtures, ids);

      const failing = await repository.complete({ ...input, audit: async () => { throw new Error('AUDIT_STORE_DOWN'); } }).catch((error: unknown) => error);
      expect(failing).toBeInstanceOf(Error);
      const untouched = await readPersistedState(database, ids.scopeA, ids.onboardingA);
      expect(untouched.settings).toEqual([]);
      expect(untouched.onboarding).toMatchObject({ profileOnboardingCompletedAt: null });

      const captured: Array<{ events: readonly { action: string; resource: string; scope?: unknown; before?: unknown; after?: Record<string, unknown> }[]; transaction: unknown }> = [];
      await repository.complete({ ...input, audit: async (events, transaction) => { captured.push({ events, transaction }); } });
      expect(captured).toHaveLength(1);
      expect(captured[0]!.transaction).toBeTruthy();
      expect(captured[0]!.events).toHaveLength(1);
      expect(captured[0]!.events[0]).toMatchObject({ action: 'company.settings.update', resource: 'company', scope: ids.scopeA });
      expect(captured[0]!.events[0]!.after).toMatchObject({ businessHours: 'Seg-Sex 09:00-18:00' });
    } finally {
      await database.shutdown();
      await resetFixtures(fixtures, ids);
      await fixtures.end();
    }
  }, 30_000);
});

type FixtureIds = {
  scopeA: { tenantId: string; companyId: string };
  scopeB: { tenantId: string; companyId: string };
  onboardingA: string;
  onboardingB: string;
  actorId: string;
};

async function seedFixtures(database: Pool, ids: FixtureIds): Promise<void> {
  for (const [scope, suffix] of [[ids.scopeA, 'a'], [ids.scopeB, 'b']] as const) {
    await database.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [scope.tenantId, `operational-${suffix}`, `Operational ${suffix.toUpperCase()}`]);
    await database.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [scope.companyId, scope.tenantId, `operational-company-${suffix}`, suffix === 'a' ? 'Commerce integration company' : 'Untouched integration company']);
  }
  await database.query("INSERT INTO users (id, email, name, status) VALUES ($1, 'operational-onboarding@dz23.test', 'Operational actor', 'active')", [ids.actorId]);
  await database.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), ids.scopeA.tenantId, ids.actorId]);
  await database.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), ids.scopeA.tenantId, ids.scopeA.companyId, ids.actorId]);
  for (const [scope, onboardingId, suffix] of [[ids.scopeA, ids.onboardingA, 'a'], [ids.scopeB, ids.onboardingB, 'b']] as const) {
    await database.query(`
      INSERT INTO billing_onboarding_requests
        (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug,
         plan_code, interval, status, tenant_id, company_id, user_id, metadata)
      VALUES ($1, $2, $3, 'Integration owner', $4, $5, $6, 'professional', 'monthly', 'completed', $7, $8, $9, '{}'::jsonb)
    `, [onboardingId, `cs_operational_${suffix}`, `operational-${suffix}@dz23.test`, suffix === 'a' ? 'Commerce integration company' : 'Untouched integration company', `operational-${suffix}`, `operational-company-${suffix}`, scope.tenantId, scope.companyId, suffix === 'a' ? ids.actorId : null]);
  }
}

async function resetFixtures(database: Pool, ids: FixtureIds): Promise<void> {
  const tenantIds = [ids.scopeA.tenantId, ids.scopeB.tenantId];
  const onboardingIds = [ids.onboardingA, ids.onboardingB];
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE operational_onboarding_audit_events NO FORCE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE operational_onboarding_audit_events DISABLE TRIGGER USER');
    await client.query('DELETE FROM operational_onboarding_audit_events WHERE onboarding_request_id = ANY($1::uuid[])', [onboardingIds]);
    await client.query('ALTER TABLE operational_onboarding_audit_events ENABLE TRIGGER USER');
    await client.query('ALTER TABLE operational_onboarding_audit_events FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await database.query('DELETE FROM workspace_records WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM company_settings WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM billing_onboarding_requests WHERE id = ANY($1::uuid[])', [onboardingIds]);
  await database.query('DELETE FROM company_memberships WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM users WHERE id::text = $1', [ids.actorId]);
  await database.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [tenantIds]);
}

async function readPersistedState(
  database: DatabaseService,
  scope: { tenantId: string; companyId: string },
  onboardingRequestId: string,
) {
  return database.withTenantScope(scope, async (tx) => {
    const [company] = await tx.select().from(companies).where(and(eq(companies.id, scope.companyId), eq(companies.tenantId, scope.tenantId)));
    const [onboarding] = await tx.select().from(billingOnboardingRequests).where(eq(billingOnboardingRequests.id, onboardingRequestId));
    const settings = await tx.select().from(companySettings).where(and(eq(companySettings.tenantId, scope.tenantId), eq(companySettings.companyId, scope.companyId)));
    const records = await tx.select().from(workspaceRecords).where(and(eq(workspaceRecords.tenantId, scope.tenantId), eq(workspaceRecords.companyId, scope.companyId)));
    const audits = await tx.select().from(operationalOnboardingAuditEvents).where(eq(operationalOnboardingAuditEvents.onboardingRequestId, onboardingRequestId));
    return { company, onboarding, settings, records, audits };
  });
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isModuleState(row: { data: unknown }): boolean {
  return objectValue(row.data).recordType === 'module_state';
}

function moduleIdOf(row: { data: unknown }): string {
  const moduleId = objectValue(row.data).moduleId;
  return typeof moduleId === 'string' ? moduleId : '';
}
