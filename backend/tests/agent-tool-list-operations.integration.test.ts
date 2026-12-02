import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleAgentToolRepository } from '../api/src/agent-executions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AgentToolOperation, AgentToolOperationListQuery, AgentToolScope } from '../api/src/agent-executions/index.js';

/*
 * F2-H2 (dívida MÉDIA da F1): o SQL de `listOperations` (cursor, `requestedBy`, `LIMIT`, estado) só
 * rodava no repositório em memória do app de teste. Aqui ele roda no Postgres real, como dz23_app
 * (RLS forçado), contra a verdade lida pelo dz23_migrator:
 *   - 230 operações da empresa A, de 10 em 10 no MESMO milissegundo: o cursor (criação, id) percorre
 *     tudo sem repetir nem pular, na ordem (criação desc, id desc);
 *   - `requestedBy` e estado vão para o WHERE; `LIMIT` é respeitado em toda página;
 *   - "expiradas" com o relógio inclui as pendentes vencidas não normalizadas; "aguardando
 *     aprovação" as deixa de fora;
 *   - a empresa B nunca aparece na A (nem a A na B).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scopeA: AgentToolScope = { tenantId, companyId: randomUUID() };
const scopeB: AgentToolScope = { tenantId, companyId: randomUUID() };
const agentA = randomUUID();
const agentB = randomUUID();
const base = '2026-12-02T10:00:00.000Z';
/** O relógio da consulta: 3 min depois da última criação; as pendentes com prazo até ele estão vencidas. */
const now = new Date('2026-12-02T10:03:00.000Z');
const payloadHash = 'a'.repeat(64);

describeWithDatabase('F2-H2: SQL de listOperations no PostgreSQL real', () => {
  let fixtures: Pool;
  let database: DatabaseService;
  let repository: DrizzleAgentToolRepository;

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 1 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000',
    })));
    repository = new DrizzleAgentToolRepository(database);
    // O gatilho do banco exige que a operação aponte para um agente da MESMA empresa.
    for (const [id, companyId] of [[agentA, scopeA.companyId], [agentB, scopeB.companyId]] as const) {
      await fixtures.query(
        "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'agents', $4::jsonb)",
        [id, tenantId, companyId, JSON.stringify({ name: 'Sofia H2', type: 'Operações', active: true })],
      );
    }
    // A: 230 operações; criação de 10 em 10 no mesmo milissegundo (23 instantes, 7 ms entre eles).
    // Quem pediu alterna entre 3 pessoas; estados variados; pendentes com prazo antes e depois de `now`.
    await fixtures.query(
      `INSERT INTO public.agent_tool_operations
         (id, tenant_id, company_id, agent_id, tool_name, requested_by, request_id, idempotency_key, approval_class,
          status, explanation, payload_hash, payload_envelope, expires_at, cost_units, created_at)
       SELECT pg_catalog.gen_random_uuid(), $1, $2, $3, 'teste.sem_registro', 'pessoa-' || (i % 3), 'req-' || i, 'h2-a-' || i, 'human_required',
              CASE WHEN i % 5 = 0 THEN 'completed' WHEN i % 7 = 0 THEN 'expired' WHEN i % 4 = 0 THEN 'cancelled' ELSE 'pending_approval' END,
              'operação ' || i, $4, '{}'::jsonb,
              CASE WHEN i % 2 = 0 THEN $6::timestamptz - pg_catalog.make_interval(mins => 1) ELSE $6::timestamptz + pg_catalog.make_interval(mins => 1) END,
              1, $5::timestamptz + ((i / 10) * 7) * interval '1 millisecond'
         FROM pg_catalog.generate_series(0, 229) AS i`,
      [tenantId, scopeA.companyId, agentA, payloadHash, base, now.toISOString()],
    );
    // B: 20 operações no mesmo intervalo de tempo (mesmo inquilino, outra empresa).
    await fixtures.query(
      `INSERT INTO public.agent_tool_operations
         (id, tenant_id, company_id, agent_id, tool_name, requested_by, request_id, idempotency_key, approval_class,
          status, explanation, payload_hash, payload_envelope, expires_at, cost_units, created_at)
       SELECT pg_catalog.gen_random_uuid(), $1, $2, $3, 'teste.sem_registro', 'pessoa-' || (i % 3), 'req-b-' || i, 'h2-b-' || i, 'human_required',
              'pending_approval', 'operação da B ' || i, $4, '{}'::jsonb, $6::timestamptz - pg_catalog.make_interval(mins => 1),
              1, $5::timestamptz + (i * 7) * interval '1 millisecond'
         FROM pg_catalog.generate_series(0, 19) AS i`,
      [tenantId, scopeB.companyId, agentB, payloadHash, base, now.toISOString()],
    );
  }, 60_000);

  afterAll(async () => {
    // Banco descartável; a limpeza não engole erro.
    if (fixtures) {
      await fixtures.query('DELETE FROM public.agent_tool_operations WHERE tenant_id = $1', [tenantId]);
      await fixtures.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    }
    await database?.shutdown();
    await fixtures?.end();
  });

  /** A verdade: o que o migrator (sem RLS de empresa) lê, na ordem da lista. */
  async function truth(companyId: string, where = 'true', params: unknown[] = []): Promise<string[]> {
    const { rows } = await fixtures.query<{ id: string }>(
      `SELECT id::text FROM public.agent_tool_operations WHERE tenant_id = $1 AND company_id = $2 AND (${where}) ORDER BY created_at DESC, id DESC`,
      [tenantId, companyId, ...params],
    );
    return rows.map((row) => row.id);
  }

  /** Percorre todas as páginas com o cursor da última linha lida; devolve ids e tamanhos. */
  async function walk(scope: AgentToolScope, query: Omit<AgentToolOperationListQuery, 'after'>) {
    const ids: string[] = [];
    const sizes: number[] = [];
    let after: AgentToolOperationListQuery['after'];
    for (let page = 0; page < 500; page += 1) {
      const rows: AgentToolOperation[] = await repository.listOperations(scope, { ...query, ...(after ? { after } : {}) });
      sizes.push(rows.length);
      ids.push(...rows.map((row) => row.id));
      if (rows.length < query.limit) return { ids, sizes };
      const last = rows.at(-1)!;
      after = { createdAt: last.createdAt, id: last.id };
    }
    throw new Error('o cursor não terminou em 500 páginas');
  }

  it('a carga tem colisão de milissegundo (senão o desempate por id não é provado)', async () => {
    const { rows } = await fixtures.query<{ grupos: number }>(
      `SELECT count(*)::int AS grupos FROM (
         SELECT created_at FROM public.agent_tool_operations WHERE tenant_id = $1 AND company_id = $2
          GROUP BY created_at HAVING count(*) = 10) AS iguais`,
      [tenantId, scopeA.companyId],
    );
    expect(rows[0]!.grupos).toBe(23);
  });

  it('cursor: 230 operações em páginas de 50, sem repetição nem buraco, na ordem (criação desc, id desc)', async () => {
    const expected = await truth(scopeA.companyId);
    expect(expected).toHaveLength(230);
    const { ids, sizes } = await walk(scopeA, { limit: 50 });
    expect(sizes).toEqual([50, 50, 50, 50, 30]);
    expect(new Set(ids).size).toBe(230);
    expect(ids).toEqual(expected);
  });

  it('cursor com página que corta um grupo do mesmo milissegundo (limite 7 e 13)', async () => {
    const expected = await truth(scopeA.companyId);
    for (const limit of [7, 13]) {
      const { ids } = await walk(scopeA, { limit });
      expect(ids).toEqual(expected);
    }
  });

  it('LIMIT respeitado: nunca mais linhas que o pedido', async () => {
    for (const limit of [1, 2, 50, 101]) {
      const rows = await repository.listOperations(scopeA, { limit });
      expect(rows).toHaveLength(limit);
    }
    expect(await repository.listOperations(scopeA, { limit: 1_000 })).toHaveLength(230);
  });

  it('requestedBy vai para o WHERE: só as da pessoa, todas, paginando', async () => {
    const expected = await truth(scopeA.companyId, 'requested_by = $3', ['pessoa-1']);
    expect(expected.length).toBeGreaterThan(50);
    const { ids } = await walk(scopeA, { requestedBy: 'pessoa-1', limit: 17 });
    expect(ids).toEqual(expected);
  });

  it('estado e quem pediu juntos', async () => {
    const expected = await truth(scopeA.companyId, "requested_by = $3 AND status = 'completed'", ['pessoa-2']);
    expect(expected.length).toBeGreaterThan(0);
    const { ids } = await walk(scopeA, { status: 'completed', requestedBy: 'pessoa-2', limit: 4 });
    expect(ids).toEqual(expected);
  });

  it('"expiradas" com o relógio: as expiradas gravadas e as pendentes vencidas ainda não normalizadas', async () => {
    const expected = await truth(scopeA.companyId, "status = 'expired' OR (status = 'pending_approval' AND expires_at <= $3)", [now]);
    const stored = await truth(scopeA.companyId, "status = 'expired'");
    expect(expected.length).toBeGreaterThan(stored.length);
    const { ids } = await walk(scopeA, { status: 'expired', now, limit: 9 });
    expect(ids).toEqual(expected);
    // Sem o relógio, só as gravadas (o comportamento da consulta crua não muda).
    expect((await walk(scopeA, { status: 'expired', limit: 9 })).ids).toEqual(stored);
  });

  it('"aguardando aprovação" com o relógio deixa as vencidas de fora', async () => {
    const expected = await truth(scopeA.companyId, "status = 'pending_approval' AND (expires_at IS NULL OR expires_at > $3)", [now]);
    expect(expected.length).toBeGreaterThan(0);
    const { ids } = await walk(scopeA, { status: 'pending_approval', now, limit: 11 });
    expect(ids).toEqual(expected);
  });

  it('a empresa B nunca aparece na A, e a A nunca na B (RLS + WHERE)', async () => {
    const inA = new Set((await walk(scopeA, { limit: 100 })).ids);
    const inB = (await walk(scopeB, { limit: 100 })).ids;
    expect(inB).toEqual(await truth(scopeB.companyId));
    expect(inB).toHaveLength(20);
    expect(inB.some((id) => inA.has(id))).toBe(false);
    expect(await repository.listOperations({ tenantId, companyId: randomUUID() }, { limit: 100 })).toEqual([]);
  });
});
