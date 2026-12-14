import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';

const databaseUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const schedulerDatabaseUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);
const scopeA = { tenantId: 'workspace-rls-tenant-a', companyId: 'workspace-rls-company-a' };
const scopeB = { tenantId: 'workspace-rls-tenant-b', companyId: 'workspace-rls-company-b' };

describeWithDatabase('PostgreSQL RLS for workspace records and activity', () => {
  it('fails closed, isolates scopes and produces one trigger-owned activity event', async () => {
    const context = await buildTestApp({ DATABASE_URL: databaseUrl, DATABASE_SCHEDULER_URL: schedulerDatabaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    const migrationPool = new Pool({ connectionString: migrationDatabaseUrl });
    const idA = randomUUID();
    const idB = randomUUID();
    try {
      await context.database.withTenantScope(scopeA, async (tx) => tx.insert(workspaceRecords).values(record(idA, scopeA, 'automations', { recordType: 'automation_rule', status: 'active', trigger: { type: 'schedule' } })));
      await context.database.withTenantScope(scopeB, async (tx) => tx.insert(workspaceRecords).values(record(idB, scopeB, 'modules', { moduleId: 'inventory', enabled: true })));
      const activeScopesBeforePause = await context.database.getSchedulerClient().execute(sql.raw('SELECT * FROM dz23_private.list_active_automation_scopes()'));
      expect(activeScopesBeforePause.rows).toContainEqual({ tenant_id: scopeA.tenantId, company_id: scopeA.companyId });

      const unscoped = await context.database.getClient().execute(sql.raw("SELECT id FROM workspace_records WHERE id IN ('" + idA + "'::uuid, '" + idB + "'::uuid)"));
      expect(unscoped.rows).toEqual([]);

      const visibleA = await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw("SELECT id FROM workspace_records WHERE id IN ('" + idA + "'::uuid, '" + idB + "'::uuid)")));
      expect(visibleA.rows).toEqual([{ id: idA }]);

      await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw(
        "UPDATE workspace_records SET data = data || '{\"status\":\"paused\",\"apiKey\":\"must-not-leak\"}'::jsonb WHERE id = '" + idA + "'::uuid",
      )));
      const eventsA = await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw(
        "SELECT action, record_id, snapshot FROM workspace_activity_events WHERE record_id = '" + idA + "'::uuid ORDER BY occurred_at, action",
      )));
      expect(eventsA.rows).toHaveLength(2);
      expect(eventsA.rows.map((event) => event.action)).toEqual(expect.arrayContaining(['created', 'updated']));
      const updateEvent = eventsA.rows.find((event) => event.action === 'updated');
      expect(updateEvent).toMatchObject({ record_id: idA, snapshot: { status: 'paused', changedFields: ['status'] } });
      expect(JSON.stringify(eventsA.rows)).not.toContain('must-not-leak');

      const crossUpdate = await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw("UPDATE workspace_records SET data = '{}'::jsonb WHERE id = '" + idB + "'::uuid RETURNING id")));
      expect(crossUpdate.rows).toEqual([]);

      await expect(context.database.withTenantScope(scopeA, async (tx) => tx.insert(workspaceRecords).values(record(randomUUID(), scopeB, 'contacts', { name: 'cross-scope' })))).rejects.toMatchObject({ cause: { code: '42501' } });

      const functions = await context.database.getClient().execute(sql.raw("SELECT p.proname, p.prosecdef, p.proconfig, p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='dz23_private' AND p.proname IN ('list_active_automation_scopes') ORDER BY p.proname"));
      expect(functions.rows).toHaveLength(1);
      for (const fn of functions.rows) {
        expect(fn.prosecdef).toBe(true);
        // FIX-F5-O1 (migração 20261213000100): SECURITY DEFINER com search_path exatamente pg_catalog (era 'pg_catalog, public').
        expect(fn.proconfig).toContain('search_path=pg_catalog');
        expect(fn.proconfig).not.toContain('search_path=pg_catalog, public');
        expect(String(fn.acl)).not.toMatch(/(?:^|,)=(?:X|[^,]*X)/u);
      }

      await expect(context.database.getClient().execute(sql.raw('SELECT * FROM dz23_private.list_active_automation_scopes()'))).rejects.toMatchObject({ cause: { code: '42501' } });
      const appRole = await context.database.getClient().execute(sql.raw('SELECT current_user AS role, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = current_user'));
      const schedulerRole = await context.database.getSchedulerClient().execute(sql.raw('SELECT current_user AS role, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = current_user'));
      expect(appRole.rows).toEqual([expect.objectContaining({ rolsuper: false, rolbypassrls: false, rolinherit: false })]);
      expect(schedulerRole.rows).toEqual([expect.objectContaining({ rolsuper: false, rolbypassrls: false, rolinherit: false })]);
      expect(appRole.rows[0]?.role).not.toBe(schedulerRole.rows[0]?.role);

      const ownership = await context.database.getClient().execute(sql.raw("SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c WHERE c.relname IN ('workspace_records', 'workspace_activity_events') ORDER BY c.relname"));
      expect(ownership.rows).toHaveLength(2);
      for (const table of ownership.rows) {
        expect(table).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
        expect(table.owner).not.toBe(appRole.rows[0]?.role);
        expect(table.owner).not.toBe(schedulerRole.rows[0]?.role);
      }

      const automationScopes = await context.database.getSchedulerClient().execute(sql.raw('SELECT * FROM dz23_private.list_active_automation_scopes()'));
      const registryRows = await migrationPool.query('SELECT tenant_id, company_id, scope_kind FROM dz23_private.scheduler_scope_registry ORDER BY scope_kind');
      expect(registryRows.rows).not.toContainEqual({ tenant_id: scopeA.tenantId, company_id: scopeA.companyId, scope_kind: 'automation' });
      expect(automationScopes.rows).not.toContainEqual({ tenant_id: scopeA.tenantId, company_id: scopeA.companyId });

      const privileges = await context.database.getSchedulerClient().execute(sql.raw("SELECT has_function_privilege(current_user, 'dz23_private.list_active_automation_scopes()', 'EXECUTE') AS can_execute"));
      expect(privileges.rows).toEqual([{ can_execute: true }]);
      await expect(context.database.getSchedulerClient().execute(sql.raw('SELECT * FROM dz23_private.scheduler_scope_registry'))).rejects.toMatchObject({ cause: { code: '42501' } });

      await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw(
        "UPDATE workspace_records SET deleted_at = now() WHERE id = '" + idA + "'::uuid",
      )));
      const finalActions = await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw(
        "SELECT action FROM workspace_activity_events WHERE record_id = '" + idA + "'::uuid",
      )));
      expect(finalActions.rows.map((event) => event.action)).toEqual(expect.arrayContaining(['created', 'updated', 'deleted']));
      expect(finalActions.rows).toHaveLength(3);

      await expect(context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw("DELETE FROM workspace_activity_events WHERE record_id = '" + idA + "'::uuid")))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql.raw("UPDATE workspace_activity_events SET action = 'deleted' WHERE record_id = '" + idA + "'::uuid")))).rejects.toMatchObject({ cause: { code: '42501' } });
    } finally {
      await context.close();
      await migrationPool.end();
    }
  });
});

function record(id: string, scope: typeof scopeA, resource: string, data: Record<string, unknown>) {
  return { id, ...scope, resource, data, createdBy: 'rls-test', updatedBy: 'rls-test', createdAt: new Date(), updatedAt: new Date() };
}
