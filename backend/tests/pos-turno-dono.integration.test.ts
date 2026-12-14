import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DatabasePosShiftOwnerReader } from '../api/src/routes/pos/pos.handlers.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * FIX-F5-O0 item 1 no Postgres real: o leitor do dono do turno das rotas antigas do PDV (pos.handlers.ts) lê, como
 * dz23_app e com o escopo da empresa, quem abriu o turno (`created_by` de pos_cash_registers):
 *   - turno pelo id (o próprio e o de outro operador), o turno aberto que o serviço usaria e a venda pelo turno dela;
 *   - turno ou venda de OUTRA empresa e id inexistente → "não encontrado" (nunca o dono de outra empresa).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const companies = { a: randomUUID(), b: randomUUID() };
const people = { caixa: `caixa-${randomUUID()}`, vendedor: `vendedor-${randomUUID()}`, outro: `outro-${randomUUID()}` };
const registers = { abertoCaixa: randomUUID(), fechadoVendedor: randomUUID(), daB: randomUUID() };
const sales = { doVendedor: randomUUID(), daB: randomUUID() };

describeWithDatabase('FIX-F5-O0: dono do turno do PDV antigo (leitor das rotas)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let reader: DatabasePosShiftOwnerReader;
  const scopeA = { tenantId: tenants.a, companyId: companies.a, businessUnitIds: [] as string[] };

  beforeAll(async () => {
    await admin.connect();
    await cleanup();
    for (const key of ['a', 'b'] as const) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-F5-O0', 'active')", [tenants[key], `tenant-fixo0-${key}-${tenants[key]}`]);
      await admin.query(
        "INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-F5-O0', 'active', 'services')",
        [companies[key], tenants[key], `company-fixo0-${key}-${companies[key]}`],
      );
    }
    const register = (id: string, tenantId: string, companyId: string, owner: string, status: 'aberto' | 'fechado', openedAt: string) => scoped(tenantId, companyId, () => admin.query(
      `INSERT INTO pos_cash_registers (id, tenant_id, company_id, operator, status, initial_amount, opened_at, closed_at, created_by, updated_by)
       VALUES ($1, $2, $3, 'Caixa SINTETICO', $4, 100, $5, $6, $7, $7)`,
      [id, tenantId, companyId, status, openedAt, status === 'fechado' ? '2026-12-13T12:00:00Z' : null, owner],
    ));
    await register(registers.fechadoVendedor, tenants.a, companies.a, people.vendedor, 'fechado', '2026-12-13T08:00:00Z');
    await register(registers.abertoCaixa, tenants.a, companies.a, people.caixa, 'aberto', '2026-12-13T13:00:00Z');
    await register(registers.daB, tenants.b, companies.b, people.outro, 'aberto', '2026-12-13T13:00:00Z');
    const sale = (id: string, tenantId: string, companyId: string, registerId: string, actor: string) => scoped(tenantId, companyId, () => admin.query(
      `INSERT INTO pos_sales (id, tenant_id, company_id, register_id, discount, subtotal, total, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, 0, 10, 10, 'concluida', $5, $5)`,
      [id, tenantId, companyId, registerId, actor],
    ));
    // A venda tem dono pelo TURNO (ADR-0008 §2.2), não por quem a gravou.
    await sale(sales.doVendedor, tenants.a, companies.a, registers.fechadoVendedor, people.outro);
    await sale(sales.daB, tenants.b, companies.b, registers.daB, people.outro);
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    reader = new DatabasePosShiftOwnerReader(database);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  /** As tabelas do PDV têm RLS forçada: o migrador grava com o escopo da empresa na transação. */
  async function scoped<T>(tenantId: string, companyId: string, work: () => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work();
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function cleanup(): Promise<void> {
    for (const key of ['a', 'b'] as const) {
      const tenantId = tenants[key];
      await scoped(tenantId, companies[key], async () => {
        await admin.query('DELETE FROM pos_sales WHERE tenant_id = $1', [tenantId]);
        await admin.query('DELETE FROM pos_cash_registers WHERE tenant_id = $1', [tenantId]);
        // Com a F5-D1 aplicada, abrir turno sem terminal cria o "Caixa 1" da empresa: sai junto (só se a tabela existir).
        const terminals = await admin.query<{ name: string | null }>("SELECT to_regclass('public.pos_terminals')::text AS name");
        if (terminals.rows[0]?.name) await admin.query('DELETE FROM pos_terminals WHERE tenant_id = $1', [tenantId]);
      });
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
  }

  it('turno pelo id: devolve quem abriu (o próprio e o de outro operador)', async () => {
    expect(await reader.registerOwner(scopeA, registers.abertoCaixa)).toEqual({ found: true, ownerId: people.caixa });
    expect(await reader.registerOwner(scopeA, registers.fechadoVendedor)).toEqual({ found: true, ownerId: people.vendedor });
  });

  it('turno aberto que o serviço usaria: o aberto mais recente da empresa (o fechado não conta)', async () => {
    expect(await reader.openRegisterOwner(scopeA)).toEqual({ found: true, ownerId: people.caixa });
  });

  it('venda: o dono é quem abriu o turno da venda', async () => {
    expect(await reader.saleOwner(scopeA, sales.doVendedor)).toEqual({ found: true, ownerId: people.vendedor });
  });

  it('turno e venda de outra empresa, ou id inexistente: não encontrado (nunca o dono de outra empresa)', async () => {
    expect(await reader.registerOwner(scopeA, registers.daB)).toEqual({ found: false });
    expect(await reader.saleOwner(scopeA, sales.daB)).toEqual({ found: false });
    expect(await reader.registerOwner(scopeA, randomUUID())).toEqual({ found: false });
    expect(await reader.saleOwner(scopeA, randomUUID())).toEqual({ found: false });
  });

  it('empresa sem turno aberto: não encontrado', async () => {
    const empty = { tenantId: tenants.b, companyId: randomUUID(), businessUnitIds: [] as string[] };
    expect(await reader.openRegisterOwner(empty)).toEqual({ found: false });
  });
});
