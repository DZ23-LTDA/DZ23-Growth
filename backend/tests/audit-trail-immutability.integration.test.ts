import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';

/*
 * F1-D1 no Postgres real: a trilha só aceita inserção.
 *   - dz23_app: UPDATE, DELETE e TRUNCATE recusados (42501, sem privilégio) e a linha fica igual;
 *   - dz23_migrator (dono da tabela): UPDATE e DELETE recusados pelo gatilho AUDIT_TRAIL_APPEND_ONLY;
 *   - a empresa B não lê (nem pelo repositório, nem por SQL direto) os eventos da empresa A,
 *     e não consegue gravar evento em nome da A.
 * Os eventos de teste ficam no banco descartável (a trilha não aceita DELETE nem do dono).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const companyA = { tenantId: `d1-tenant-${randomUUID()}`, companyId: `d1-company-a-${randomUUID()}` };
const companyB = { tenantId: companyA.tenantId, companyId: `d1-company-b-${randomUUID()}` };
const recordId = `cust-${randomUUID()}`;

function requestFor(scope: { tenantId: string; companyId: string }, actorId: string): FastifyRequest {
  return {
    id: `req-${randomUUID()}`,
    ip: '198.51.100.20',
    authenticated: true,
    actor: { id: actorId, role: 'manager', tenantId: scope.tenantId, companyId: scope.companyId, companyIds: [scope.companyId] },
    membershipContext: {
      actorId, tenantId: scope.tenantId, companyId: scope.companyId, tenantRole: 'operator', companyRole: 'company_admin',
      status: 'active', allowedCompanyIds: [scope.companyId], roles: ['operator', 'company_admin'],
    },
  } as unknown as FastifyRequest;
}

describeWithDatabase('trilha de auditoria só-inserção no banco real (F1-D1)', () => {
  // Tudo criado no beforeAll: sem as URLs a suíte é pulada e o corpo do describe não pode quebrar.
  let app: Pool;
  let migrator: Pool;
  let database: DatabaseService;
  let repository: DrizzleAuditTrailRepository;
  let audit: AuditTrailService;
  let eventId = '';

  beforeAll(async () => {
    app = new Pool({ connectionString: appUrl, max: 1 });
    migrator = new Pool({ connectionString: migrationUrl, max: 1 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    repository = new DrizzleAuditTrailRepository(database);
    audit = new AuditTrailService({ repository, ipSalt: 'sal-de-integracao-da-auditoria-com-32-caracteres', nodeEnv: 'test' });
    await audit.record(requestFor(companyA, 'user-a'), {
      action: 'record.update', resource: 'customers', recordId, summary: 'Cliente atualizado',
      before: { name: 'A', password: 'velha-123' }, after: { name: 'B', password: 'nova-456' },
    });
    const { rows } = await migrator.query<{ id: string }>(
      'SELECT id::text FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3',
      [companyA.tenantId, companyA.companyId, recordId],
    );
    expect(rows).toHaveLength(1);
    eventId = rows[0]!.id;
  });

  afterAll(async () => {
    await database.shutdown();
    await app.end();
    await migrator.end();
  });

  it('grava pelo app com escopo, sem senha em texto e com IP só em hash', async () => {
    const { rows } = await migrator.query<{ actor_kind: string; changes: unknown; ip_hash: string; summary: string; occurred_at: Date }>(
      'SELECT actor_kind, changes, ip_hash, summary, occurred_at FROM public.audit_trail WHERE id = $1', [eventId],
    );
    expect(rows[0]).toMatchObject({ actor_kind: 'user', changes: { name: ['A', 'B'], password: ['[oculto]', '[oculto]'] }, summary: 'Cliente atualizado' });
    expect(rows[0]!.ip_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(rows[0]!.occurred_at).toBeInstanceOf(Date);
    expect(JSON.stringify(rows[0])).not.toMatch(/velha-123|nova-456|198\.51\.100\.20/u);
  });

  it('dz23_app: UPDATE, DELETE e TRUNCATE falham (42501) e a linha fica igual', async () => {
    const client = await app.connect();
    try {
      for (const statement of [
        "UPDATE public.audit_trail SET summary = 'adulterado' WHERE id = $1",
        'DELETE FROM public.audit_trail WHERE id = $1',
        'TRUNCATE public.audit_trail',
      ]) {
        await client.query('BEGIN');
        try {
          await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [companyA.tenantId, companyA.companyId]);
          const params = statement.includes('$1') ? [eventId] : [];
          await expect(client.query(statement, params), statement).rejects.toMatchObject({ code: '42501' });
        } finally {
          await client.query('ROLLBACK');
        }
      }
    } finally {
      client.release();
    }
    const { rows } = await migrator.query<{ summary: string }>('SELECT summary FROM public.audit_trail WHERE id = $1', [eventId]);
    expect(rows[0]!.summary).toBe('Cliente atualizado');
  });

  it('dz23_migrator (dono): UPDATE e DELETE falham com AUDIT_TRAIL_APPEND_ONLY; TRUNCATE também é recusado', async () => {
    for (const statement of [
      "UPDATE public.audit_trail SET summary = 'adulterado' WHERE id = $1",
      'DELETE FROM public.audit_trail WHERE id = $1',
    ]) {
      await expect(migrator.query(statement, [eventId]), statement).rejects.toMatchObject({
        message: expect.stringContaining('AUDIT_TRAIL_APPEND_ONLY'),
        code: '42501',
      });
    }
    const client = await migrator.connect();
    try {
      await client.query('BEGIN');
      await expect(client.query('TRUNCATE public.audit_trail')).rejects.toMatchObject({ message: expect.stringContaining('APPEND_ONLY') });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const { rows } = await migrator.query<{ total: number }>('SELECT count(*)::int AS total FROM public.audit_trail WHERE id = $1', [eventId]);
    expect(rows[0]!.total).toBe(1);
  });

  it('a empresa B não lê os eventos da A (repositório e SQL direto) e a A lê os seus', async () => {
    expect(await repository.listByRecord(companyB, 'customers', recordId)).toEqual([]);
    const own = await repository.listByRecord(companyA, 'customers', recordId);
    expect(own.map((event) => event.id)).toEqual([eventId]);

    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [companyB.tenantId, companyB.companyId]);
      const { rows } = await client.query('SELECT id FROM public.audit_trail WHERE id = $1', [eventId]);
      expect(rows).toEqual([]);
      await client.query('ROLLBACK');
      // Sem escopo na transação, nada aparece (falha fechada).
      const { rows: unscoped } = await client.query('SELECT id FROM public.audit_trail WHERE id = $1', [eventId]);
      expect(unscoped).toEqual([]);
    } finally {
      client.release();
    }
  });

  it('a empresa B não grava evento em nome da A (RLS do INSERT)', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [companyB.tenantId, companyB.companyId]);
      await expect(client.query(
        `INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, summary)
         VALUES ($1, $2, 'intruso', 'user', 'record.update', 'customers', 'forjado')`,
        [companyA.tenantId, companyA.companyId],
      )).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('actor_kind fora da lista é recusado pelo banco', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [companyA.tenantId, companyA.companyId]);
      await expect(client.query(
        `INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, summary)
         VALUES ($1, $2, 'x', 'robo', 'record.update', 'customers', 'x')`,
        [companyA.tenantId, companyA.companyId],
      )).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
