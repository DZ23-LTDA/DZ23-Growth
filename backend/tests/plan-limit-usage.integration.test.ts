import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { DrizzleBillingPersistenceClient, DrizzleBillingRepository } from '../api/src/billing/repositories/index.js';
import { buildTestApp } from './helpers/app.js';

/*
 * F0-D6c item 8: consumeUsage, a reserva de armazenamento e a trava de limite contados
 * contra o Postgres real (papel dz23_app, RLS ligado). Antes ficavam NOT_TESTED: os
 * testes de memória não reproduzem ON CONFLICT parcial, RLS nem duas transações.
 *
 * Precisa de RLS_DATABASE_INTEGRATION_URL (dz23_app) e RLS_MIGRATION_DATABASE_INTEGRATION_URL
 * (dz23_migrator, só para limpar as linhas do teste no fim).
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const empresaA = { tenantId: `d6c-tenant-${run}`, companyId: `d6c-company-a-${run}` };
const empresaB = { tenantId: `d6c-tenant-${run}`, companyId: `d6c-company-b-${run}` };
const empresaC = { tenantId: `d6c-tenant-${run}`, companyId: `d6c-company-c-${run}` };
const month = { periodStart: '2026-11-01T00:00:00.000Z', periodEnd: '2026-12-01T00:00:00.000Z' };

describeWithDatabase('cotas do plano no Postgres real (F0-D6c)', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: appUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
    await admin.connect();
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.usage_counters WHERE tenant_id = $1', [empresaA.tenantId]);
    await admin.query('DELETE FROM public.storage_quota_reservations WHERE tenant_id = $1', [empresaA.tenantId]);
    await admin.end();
    await context.close();
  });

  describe('consumeUsage (notas fiscais, Sofia)', () => {
    const fiscal = (scope: typeof empresaA, amount = 1, limit = 3) =>
      repository.consumeUsage({ ...scope, featureKey: 'usage.fiscal_documents', ...month, amount, limit });

    it('no limite passa; acima recusa sem somar; o total fica no limite', async () => {
      expect(await fiscal(empresaA)).toEqual({ allowed: true, quantity: 1 });
      expect(await fiscal(empresaA)).toEqual({ allowed: true, quantity: 2 });
      expect(await fiscal(empresaA)).toEqual({ allowed: true, quantity: 3 });
      expect(await fiscal(empresaA)).toEqual({ allowed: false, quantity: 3 });
      expect(await repository.readUsage({ ...empresaA, featureKey: 'usage.fiscal_documents', ...month })).toBe(3);
    });

    it('limite 0 recusa a primeira; -1 não tem limite', async () => {
      const sofia = (limit: number) => repository.consumeUsage({ ...empresaA, featureKey: 'usage.sofia_messages', ...month, amount: 1, limit });
      expect(await sofia(0)).toEqual({ allowed: false, quantity: 0 });
      for (let index = 0; index < 5; index += 1) expect((await sofia(-1)).allowed).toBe(true);
    });

    it('devolução tira do total e nunca deixa negativo', async () => {
      const key = { ...empresaA, featureKey: 'usage.fiscal_refund', ...month };
      await repository.consumeUsage({ ...key, amount: 1, limit: 10 });
      expect(await repository.releaseUsage({ ...key, amount: 1 })).toEqual({ quantity: 0 });
      expect(await repository.releaseUsage({ ...key, amount: 5 })).toEqual({ quantity: 0 });
      expect(await repository.releaseUsage({ ...empresaA, featureKey: 'usage.nunca_usado', ...month, amount: 1 })).toEqual({ quantity: 0 });
    });

    it('duas transações concorrentes na última vaga: só uma passa', async () => {
      const key = { ...empresaA, featureKey: 'usage.concorrencia', ...month };
      await repository.consumeUsage({ ...key, amount: 4, limit: 5 });
      const results = await Promise.all([1, 2, 3, 4].map(() => repository.consumeUsage({ ...key, amount: 1, limit: 5 })));
      expect(results.filter((result) => result.allowed)).toHaveLength(1);
      expect(await repository.readUsage(key)).toBe(5);
    });

    it('isolamento: a empresa B tem o próprio contador e não enxerga o da A', async () => {
      expect(await fiscal(empresaB)).toEqual({ allowed: true, quantity: 1 });
      const visible = await context.database.withTenantScope(empresaB, (tx) => tx.execute(
        sql`SELECT company_id FROM public.usage_counters WHERE tenant_id = ${empresaA.tenantId}`,
      ));
      const rows = visible.rows as Array<{ company_id: string }>;
      // F0-D6e: lista vazia passaria no every; a B enxerga as próprias linhas e só elas.
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.company_id === empresaB.companyId)).toBe(true);
    });
  });

  describe('reserva de armazenamento', () => {
    const limitKib = 100;
    const future = () => new Date(Date.now() + 60_000);

    it('reserva, idempotência, confirmação e devolução; nunca negativo', async () => {
      const now = new Date();
      expect(await repository.reserveStorage({ ...empresaA, resourceKey: 'asset:1', kib: 40, limitKib, expiresAt: future(), now }))
        .toEqual({ allowed: true, usedKib: 40 });
      expect(await repository.reserveStorage({ ...empresaA, resourceKey: 'asset:1', kib: 40, limitKib, expiresAt: future(), now }))
        .toEqual({ allowed: true, usedKib: 40 });
      expect(await repository.confirmStorage({ ...empresaA, resourceKey: 'asset:1', kib: 40, limitKib, now }))
        .toEqual({ allowed: true, usedKib: 40 });
      expect(await repository.reserveStorage({ ...empresaA, resourceKey: 'asset:2', kib: 70, limitKib, expiresAt: future(), now }))
        .toEqual({ allowed: false, usedKib: 40 });
      expect(await repository.releaseStorage({ ...empresaA, resourceKey: 'asset:1', now })).toEqual({ usedKib: 0 });
      expect(await repository.releaseStorage({ ...empresaA, resourceKey: 'asset:1', now })).toEqual({ usedKib: 0 });
      expect(await repository.releaseStorage({ ...empresaA, resourceKey: 'asset:inexistente', now })).toEqual({ usedKib: 0 });
    });

    it('reserva vencida sem confirmação deixa de contar', async () => {
      const now = new Date();
      await repository.reserveStorage({ ...empresaA, resourceKey: 'asset:abandonado', kib: 90, limitKib, expiresAt: new Date(now.getTime() + 1_000), now });
      const later = new Date(now.getTime() + 5_000);
      expect(await repository.storageUsage({ ...empresaA, now: later })).toBe(0);
      expect(await repository.reserveStorage({ ...empresaA, resourceKey: 'asset:novo', kib: 90, limitKib, expiresAt: new Date(later.getTime() + 60_000), now: later }))
        .toEqual({ allowed: true, usedKib: 90 });
      await repository.releaseStorage({ ...empresaA, resourceKey: 'asset:novo', now: later });
    });

    it('reservas concorrentes da mesma empresa não passam do limite juntas', async () => {
      const now = new Date();
      // Empresa própria: as reservas dos testes acima (algumas ainda não vencidas) não entram na conta.
      const results = await Promise.all([1, 2, 3].map((index) =>
        repository.reserveStorage({ ...empresaC, resourceKey: `asset:corrida-${index}`, kib: 45, limitKib, expiresAt: future(), now })));
      expect(results.filter((result) => result.allowed)).toHaveLength(2);
      expect(await repository.storageUsage({ ...empresaC, now })).toBe(90);
    });

    it('isolamento: a reserva da A não ocupa espaço da B', async () => {
      const now = new Date();
      expect(await repository.reserveStorage({ ...empresaB, resourceKey: 'asset:1', kib: 100, limitKib, expiresAt: future(), now }))
        .toEqual({ allowed: true, usedKib: 100 });
    });
  });

  describe('trava de limite contado (convites simultâneos)', () => {
    it('withUsageLock serializa a mesma empresa: contagem + inserção não intercalam', async () => {
      let seats = 0;
      const order: string[] = [];
      const add = (label: string) => repository.withUsageLock({ ...empresaA, lockKey: 'limit:users' }, async () => {
        const current = seats;
        order.push(`start:${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (current >= 1) { order.push(`refused:${label}`); return false; }
        seats = current + 1;
        order.push(`end:${label}`);
        return true;
      });
      const results = await Promise.all([add('a'), add('b')]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(seats).toBe(1);
      expect(order[1]).not.toMatch(/^start:/u);
    });
  });
});

/*
 * F0-D6d (Codex D6c, achado 4): a trava segura uma conexão do pool enquanto o corpo
 * (contar membros, gravar o convite) usa outras. Com mais requisições simultâneas
 * que conexões, todas as conexões ficavam presas esperando a trava ou segurando-a, e o
 * corpo não conseguia conexão: o pool esgotava. Pool de 2 e 8 travas ao mesmo tempo.
 */
describeWithDatabase('trava de limite com concorrência maior que o pool (F0-D6d)', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MIN: '0',
      DATABASE_POOL_MAX: '2',
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
  });

  afterAll(async () => {
    await context.close();
  });

  const body = (scope: { tenantId: string; companyId: string }) => async () => {
    // O corpo usa o banco por outra transação, como a contagem de membros na rota.
    const counted = await context.database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT pg_catalog.pg_sleep(0.05), 1 AS one`));
    return (counted.rows as Array<{ one: number }>)[0]?.one;
  };

  it('8 empresas diferentes ao mesmo tempo com pool de 2: todas terminam', async () => {
    const scopes = Array.from({ length: 8 }, (_, index) => ({ tenantId: `d6d-tenant-${run}`, companyId: `d6d-pool-${index}-${run}` }));
    const results = await Promise.all(scopes.map((scope) => repository.withUsageLock({ ...scope, lockKey: 'limit:users' }, body(scope))));
    expect(results).toEqual(scopes.map(() => 1));
  }, 30_000);

  it('8 requisições da mesma empresa com pool de 2: serializa e todas terminam', async () => {
    const scope = { tenantId: `d6d-tenant-${run}`, companyId: `d6d-pool-same-${run}` };
    let inside = 0;
    let maxInside = 0;
    const results = await Promise.all(Array.from({ length: 8 }, () => repository.withUsageLock({ ...scope, lockKey: 'limit:users' }, async () => {
      inside += 1; maxInside = Math.max(maxInside, inside);
      try { return await body(scope)(); } finally { inside -= 1; }
    })));
    expect(results).toEqual(Array.from({ length: 8 }, () => 1));
    expect(maxInside).toBe(1);
  }, 30_000);
});
