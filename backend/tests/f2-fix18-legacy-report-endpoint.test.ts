import { afterEach, describe, expect, it } from 'vitest';

import { inMemoryLegacyMigrationReportReader } from '../api/src/legacy-migration-report/legacy-migration-report.js';
import { buildLegacyReportApp } from './helpers/legacy-report-app.js';

import type { FastifyInstance } from 'fastify';
import type { LegacyReportActor } from './helpers/legacy-report-app.js';

/*
 * F2-FIX18 (parecer Codex da FIX15/16, item 7): GET /api/legacy-migration-report com sucesso (sem
 * banco; o leitor do Postgres com RLS pela mesma rota está em f2-fix18.integration.test.ts):
 *   - quem administra a empresa A recebe 200 com a contagem, a lista (recurso, id, motivo, rótulo) e a
 *     data do relatório da A;
 *   - quem administra a B recebe o da B (vazio), nunca o da A — nem pedindo ?companyId da A (403);
 *   - vendedor (sem settings.edit) recebe 403.
 */
const tenant = 'tenant-fix18-relatorio';
const companyA = 'empresa-a-fix18';
const companyB = 'empresa-b-fix18';
const LEGACY_ID = '0b6f3c1e-5a4d-4c2b-9e8f-1a2b3c4d5e6f';

const actors: Record<string, LegacyReportActor> = {
  donoA: { id: 'user-dono-a', companyId: companyA, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  donoB: { id: 'user-dono-b', companyId: companyB, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  vendedorA: { id: 'user-vendedor-a', companyId: companyA, companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
};

const reports = new Map([
  [`${tenant}\u001f${companyA}`, [{ notMigrated: [{ resource: 'contacts', id: LEGACY_ID, reason: 'documento_invalido' }], updatedAt: '2026-12-02T10:00:00.000Z' }]],
]);

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function app(): Promise<FastifyInstance> {
  const built = await buildLegacyReportApp(tenant, actors, inMemoryLegacyMigrationReportReader(reports, new Map([[LEGACY_ID, 'Cliente Antigo Ltda']])));
  apps.push(built);
  return built;
}

const get = (target: FastifyInstance, actor: string | null, url = '/api/legacy-migration-report') =>
  target.inject({ method: 'GET', url, headers: actor ? { 'x-test-actor': actor } : {} });

describe('F2-FIX18: GET /api/legacy-migration-report', () => {
  it('quem administra a A recebe 200 com o relatório da A', async () => {
    const response = await get(await app(), 'donoA');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        notMigratedCount: 1,
        items: [{ resource: 'contacts', id: LEGACY_ID, reason: 'documento_invalido', label: 'Cliente Antigo Ltda' }],
        generatedAt: '2026-12-02T10:00:00.000Z',
      },
    });
  });

  it('quem administra a B não vê o relatório da A: o da B vem vazio, e pedir a A é 403', async () => {
    const target = await app();
    const own = await get(target, 'donoB');
    expect(own.statusCode).toBe(200);
    expect(own.json().data).toEqual({ notMigratedCount: 0, items: [], generatedAt: null });
    expect(own.body).not.toContain(LEGACY_ID);
    const other = await get(target, 'donoB', `/api/legacy-migration-report?companyId=${companyA}`);
    expect(other.statusCode).toBe(403);
    expect(other.body).not.toContain(LEGACY_ID);
  });

  it('vendedor (sem settings.edit) recebe 403; sem sessão, 401', async () => {
    const target = await app();
    const denied = await get(target, 'vendedorA');
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('ACCESS_ACTION_DENIED');
    expect((await get(target, null)).statusCode).toBe(401);
  });
});
