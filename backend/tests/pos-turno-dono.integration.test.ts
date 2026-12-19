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
const registers = { abertoCaixa: randomUUID(), fechadoVendedor: randomUUID(), abertoComum: randomUUID(), daB: randomUUID() };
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
    // F5-L1 (antigo → novo): antes o turno entrava SEM terminal e o gatilho da D1 o ligava ao "Caixa 1" da empresa; desde o
    // corte, terminal_id é NOT NULL e o banco não cria mais o "Caixa 1". A preparação grava o MESMO "Caixa 1" que o serviço do
    // caminho antigo cria (id determinístico, CAIXA-1, is_legacy_default): o leitor das rotas antigas só olha esse terminal.
    // Um terminal comum da empresa A recebe um turno aberto MAIS RECENTE, que o leitor não pode escolher.
    const terminals = new Map<string, string>();
    const terminalOf = async (tenantId: string, companyId: string, kind: 'caixa1' | 'comum' = 'caixa1') => {
      const cacheKey = `${companyId}|${kind}`;
      if (!terminals.has(cacheKey)) {
        const legacy = kind === 'caixa1';
        const row = await scoped(tenantId, companyId, () => admin.query<{ id: string }>(
          `INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, is_legacy_default, created_by, updated_by)
           VALUES (CASE WHEN $4::boolean THEN md5('dz23:f5:pos-terminal-caixa-1:v1|' || $6::text || '|' || $7::text || '|')::uuid ELSE gen_random_uuid() END,
                   $1, $2, $3, CASE WHEN $4::boolean THEN 'CAIXA-1' ELSE 'SINT-COMUM' END, $4::boolean, $5, $5) RETURNING id::text AS id`,
          [tenantId, companyId, legacy ? 'Caixa 1' : 'Caixa comum SINTETICO', legacy, legacy ? 'system:pdv-caixa-1' : 'dono', tenantId, companyId]));
        terminals.set(cacheKey, row.rows[0]!.id);
      }
      return terminals.get(cacheKey)!;
    };
    // Dinheiro só em centavos (F5-L1: a coluna antiga em reais é só leitura; o banco a calcula a partir dos centavos).
    const register = async (id: string, tenantId: string, companyId: string, owner: string, status: 'aberto' | 'fechado', openedAt: string,
      kind: 'caixa1' | 'comum' = 'caixa1') => {
      const terminalId = await terminalOf(tenantId, companyId, kind);
      return scoped(tenantId, companyId, () => admin.query(
        `INSERT INTO pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at, closed_at, created_by, updated_by)
         VALUES ($1, $2, $3, $8, 'Caixa SINTETICO', $4, 10000, $5, $6, $7, $7)`,
        [id, tenantId, companyId, status, openedAt, status === 'fechado' ? '2026-12-13T12:00:00Z' : null, owner, terminalId],
      ));
    };
    await register(registers.fechadoVendedor, tenants.a, companies.a, people.vendedor, 'fechado', '2026-12-13T08:00:00Z');
    await register(registers.abertoCaixa, tenants.a, companies.a, people.caixa, 'aberto', '2026-12-13T13:00:00Z');
    await register(registers.abertoComum, tenants.a, companies.a, people.outro, 'aberto', '2026-12-13T14:00:00Z', 'comum');
    await register(registers.daB, tenants.b, companies.b, people.outro, 'aberto', '2026-12-13T13:00:00Z');
    const sale = (id: string, tenantId: string, companyId: string, registerId: string, actor: string) => scoped(tenantId, companyId, () => admin.query(
      `INSERT INTO pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, 0, 1000, 1000, 'concluida', $5, $5)`,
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

  it('turno aberto que o serviço usaria: o aberto mais recente do "Caixa 1" da empresa (o fechado e o de outro terminal não contam)', async () => {
    // F5-L1: o turno aberto às 14h num terminal comum é mais recente, mas o caminho antigo só usa o "Caixa 1" (F5-D2).
    expect(await reader.openRegisterOwner(scopeA)).toEqual({ found: true, ownerId: people.caixa });
    expect(await reader.registerOwner(scopeA, registers.abertoComum)).toEqual({ found: true, ownerId: people.outro });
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
