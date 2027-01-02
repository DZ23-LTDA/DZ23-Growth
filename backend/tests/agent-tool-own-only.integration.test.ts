import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleAgentToolRepository } from '../api/src/agent-executions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { buildTestAgentToolService, manager, requestTool, sellerApprover, sofiaOwnOnly, TEST_AGENT_ID, TestRecordOwners } from './helpers/agent-tool-fixtures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AgentToolOperation, AgentToolScope, AgentToolService } from '../api/src/agent-executions/index.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * F2-H2 (dívida MÉDIA da F1): o teste de integração da lista "só os seus" só provava a EXCLUSÃO
 * (o usuário não tinha operação própria). Aqui o serviço real roda com o repositório Drizzle no
 * Postgres (dz23_app, RLS forçado) e prova a visibilidade POSITIVA: quem tem a Sofia "só os seus"
 * e operações próprias vê exatamente as dele (nem uma a mais, nem uma a menos), paginando; vendas
 * "só os seus" idem pelo registro; o gerente vê todas. Também no banco: aprovar a própria grava
 * `completed`; a do colega é negada sem gravar; "expiradas" normaliza e grava só as visíveis; a
 * operação concluída com o registro ilegível não devolve 503.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scope: AgentToolScope = { tenantId: randomUUID(), companyId: randomUUID() };
let clock = new Date('2026-12-02T12:00:00.000Z');
const tick = () => { clock = new Date(clock.getTime() + 1); return clock; };

describeWithDatabase('F2-H2: Sofia "só os seus" com operações próprias, no PostgreSQL real', () => {
  let fixtures: Pool;
  let database: DatabaseService;
  let service: AgentToolService;
  const records = new TestRecordOwners();
  const own: Record<'vendedor1' | 'vendedor3' | 'colega', AgentToolOperation[]> = { vendedor1: [], vendedor3: [], colega: [] };

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 1 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    // O gatilho do banco exige que a operação (e a concessão) aponte para um agente da MESMA empresa.
    await fixtures.query(
      "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'agents', $4::jsonb)",
      [TEST_AGENT_ID, scope.tenantId, scope.companyId, JSON.stringify({ name: 'Sofia H2', type: 'Operações', active: true })],
    );
    // Relógio que anda 1 ms a cada 3 leituras: criações no mesmo milissegundo e em sequência.
    let calls = 0;
    service = await buildTestAgentToolService(new DrizzleAgentToolRepository(database), scope, records, () => { calls += 1; return calls % 3 === 0 ? tick() : clock; });
    const recordOf1 = records.add('vendedor-1');
    const recordOf3 = records.add('vendedor-3');
    const recordOfColleague = records.add('colega');
    for (let index = 0; index < 4; index += 1) own.vendedor1.push(await requestTool(service, scope, 'vendedor-1', sofiaOwnOnly));
    own.vendedor1.push(await requestTool(service, scope, 'vendedor-1', sofiaOwnOnly, recordOf1));
    for (let index = 0; index < 3; index += 1) own.vendedor3.push(await requestTool(service, scope, 'vendedor-3', sellerApprover, recordOf3));
    for (let index = 0; index < 5; index += 1) own.colega.push(await requestTool(service, scope, 'colega', manager));
    // O colega pede sobre o registro do vendedor 3: vendas "só os seus" esconde (não foi ele quem pediu).
    own.colega.push(await requestTool(service, scope, 'colega', manager, recordOf3));
    own.colega.push(await requestTool(service, scope, 'colega', manager, recordOfColleague));
  }, 60_000);

  afterAll(async () => {
    // Banco descartável; a trilha (agent_tool_audit_events) é só-inserção e fica com o inquilino aleatório.
    if (fixtures) {
      await fixtures.query('DELETE FROM public.agent_tool_operations WHERE tenant_id = $1', [scope.tenantId]);
      await fixtures.query('DELETE FROM public.agent_tool_grants WHERE tenant_id = $1', [scope.tenantId]);
      await fixtures.query('DELETE FROM public.agent_tool_limits WHERE tenant_id = $1', [scope.tenantId]);
      await fixtures.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [scope.tenantId]);
    }
    await database?.shutdown();
    await fixtures?.end();
  });

  async function statusInDatabase(id: string): Promise<string | undefined> {
    const { rows } = await fixtures.query<{ status: string }>('SELECT status FROM public.agent_tool_operations WHERE id = $1', [id]);
    return rows[0]?.status;
  }

  async function walk(actorId: string, access: EffectiveAccess, limit: number, status?: 'expired' | 'pending_approval') {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const result = await service.listPage(scope, { ...(status ? { status } : {}), limit, ...(cursor ? { cursor } : {}), viewer: { actorId, access } });
      ids.push(...result.items.map((item) => item.id));
      if (!result.nextCursor) return ids;
      cursor = result.nextCursor;
    }
    throw new Error('o cursor não terminou');
  }

  const sorted = (items: Array<{ id: string }> | string[]) => items.map((item) => (typeof item === 'string' ? item : item.id)).sort();

  it('as operações foram gravadas no banco (o teste não roda no vazio)', async () => {
    const { rows } = await fixtures.query<{ total: number }>('SELECT count(*)::int AS total FROM public.agent_tool_operations WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
    expect(rows[0]!.total).toBe(15);
  });

  it('Sofia "só os seus" vê EXATAMENTE as próprias 5, paginando de 2 em 2 (positivo, não só exclusão)', async () => {
    const ids = await walk('vendedor-1', sofiaOwnOnly, 2);
    expect(ids).toHaveLength(5);
    expect(sorted(ids)).toEqual(sorted(own.vendedor1));
  });

  it('vendas "só os seus": o vendedor 3 vê exatamente as 3 que pediu sobre o registro dele (não a do colega no mesmo registro)', async () => {
    const ids = await walk('vendedor-3', sellerApprover, 2);
    expect(sorted(ids)).toEqual(sorted(own.vendedor3));
  });

  it('o gerente vê todas as 15, sem repetir', async () => {
    const ids = await walk('gerente-1', manager, 4);
    expect(new Set(ids).size).toBe(15);
    expect(sorted(ids)).toEqual(sorted([...own.vendedor1, ...own.vendedor3, ...own.colega]));
  });

  it('aprovar a própria grava completed; a do colega é negada (404) e segue pendente no banco', async () => {
    const mine = own.vendedor1[0]!;
    expect((await service.approve(scope, mine.id, 'vendedor-1', 'aprova-propria', sofiaOwnOnly)).status).toBe('completed');
    expect(await statusInDatabase(mine.id)).toBe('completed');
    const colleague = own.colega[0]!;
    await expect(service.approve(scope, colleague.id, 'vendedor-1', 'aprova-alheia', sofiaOwnOnly)).rejects.toMatchObject({ code: expect.stringMatching(/_NOT_FOUND$/u), statusCode: 404 });
    expect(await statusInDatabase(colleague.id)).toBe('pending_approval');
  });

  it('concluída com o registro ilegível: 403 AGENT_TOOL_RECORD_UNVERIFIED para quem dependia do registro; o gerente recebe o estado', async () => {
    const target = own.colega.at(-1)!;
    expect((await service.approve(scope, target.id, 'gerente-1', 'aprova-gerente', manager)).status).toBe('completed');
    records.failReads = true;
    try {
      await expect(service.approve(scope, target.id, 'vendedor-1', 'a-ilegivel', sofiaOwnOnly)).rejects.toMatchObject({ code: 'AGENT_TOOL_RECORD_UNVERIFIED', statusCode: 403 });
      expect((await service.cancel(scope, target.id, 'gerente-1', 'c-ilegivel', manager)).status).toBe('completed');
    } finally {
      records.failReads = false;
    }
    expect(await statusInDatabase(target.id)).toBe('completed');
  });

  it('"expiradas" depois do prazo: o vendedor vê as próprias vencidas e só elas são gravadas como expiradas', async () => {
    clock = new Date(clock.getTime() + 31 * 60_000);
    const pendingMine = own.vendedor1.slice(1);
    const ids = await walk('vendedor-1', sofiaOwnOnly, 2, 'expired');
    expect(sorted(ids)).toEqual(sorted(pendingMine));
    for (const operation of pendingMine) expect(await statusInDatabase(operation.id)).toBe('expired');
    // As do colega não foram lidas por ele: seguem pendentes no banco até alguém que as vê listar.
    expect(await statusInDatabase(own.colega[1]!.id)).toBe('pending_approval');
    expect(await walk('vendedor-1', sofiaOwnOnly, 2, 'pending_approval')).toEqual([]);
  });
});
