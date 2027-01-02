import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { posSaleDayJoin, posSaleDayOf } from '../api/src/pos/pos-sale-day.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * REQ-F4-095: o dia da venda do caixa é calculado em dois lugares, na função (preço, imposto, nota) e em SQL (listas). Os dois dão o mesmo
 * dia em toda combinação de virada, fuso, turno, hora do aparelho e chegada. O dia certo de cada caso está em `fiscal-dia-da-nota-do-caixa`.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** Meia-noite da virada em São Paulo; as outras horas são minutos contados dela. */
const TURNS = ['2027-01-01T03:00:00Z', '2027-03-01T03:00:00Z', '2028-01-01T03:00:00Z'];
const SHIFT_OPENED = -900;
const SHIFT_CLOSED = [null, -60, 0, 90];
/** Sem hora = com internet. Antes da abertura, antes, no instante e depois de cada fechamento, e no dia seguinte. */
const SOLD = [null, -1_560, -90, -60, -57, 0, 3, 93, 600];
const RECORDED = [-30, 75, 600, 4_320];
/** `null` = caixa sem loja: vale o fuso da matriz. */
const ZONES = ['America/Sao_Paulo', 'America/Manaus', 'America/Noronha', null] as const;
const HEAD_OFFICE_ZONE = 'America/Manaus';

describeWithDatabase('dia da venda do caixa: a função e o SQL das listas', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const [tenantId, companyId] = [randomUUID(), randomUUID()];
  const scope = { tenantId, companyId };
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl! })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Tenant SINTETICO DIA', 'active')", [tenantId, `tenant-dia-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status, timezone) VALUES ($1, $2, $3, 'Empresa SINTETICO DIA', 'active', 'America/Sao_Paulo')", [companyId, tenantId, `company-dia-${companyId}`]);
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false), set_config('dz23.business_unit_ids', '', false)", [tenantId, companyId]);
  }, 60_000);

  afterAll(async () => {
    const tables = ['pos_sales', 'pos_cash_registers', 'pos_terminals', 'company_establishments', 'audit_trail'];
    try {
      await admin.query('BEGIN');
      for (const table of [...tables, 'companies']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      await admin.query('DELETE FROM public.companies WHERE tenant_id::text = $1', [tenantId]);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
      for (const table of [...tables, 'companies']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    } finally {
      await admin.end();
      await database?.shutdown();
    }
  }, 60_000);

  const place = async (name: string, cnpj: string, timeZone: string, headOffice: boolean): Promise<string> => (await admin.query<{ id: string }>(
    "INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'teste:dia') RETURNING id::text AS id",
    [tenantId, companyId, headOffice, name, cnpj, timeZone])).rows[0]!.id;

  it('dão o mesmo dia e a mesma prova nas bordas de 31/12 e de 28/02', async () => {
    await place('Matriz SINTETICA', '12345678000195', HEAD_OFFICE_ZONE, true);
    const cnpjs = ['11222333000262', '11222333000343', '11222333000424'];
    const expected = new Map<string, { day: string; provenOn: string }>();
    let moved = 0;
    for (const [index, zone] of ZONES.entries()) {
      const establishment = zone === null ? null : await place(`Loja SINTETICA ${zone}`, cnpjs[index]!, zone, false);
      const terminal = randomUUID();
      await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by, establishment_id) VALUES ($1, $2, $3, $4, $4, 'teste:dia', 'teste:dia', $5)",
        [terminal, tenantId, companyId, `DIA${index}`, establishment]);
      for (const turn of TURNS) {
        const at = (minutes: number | null) => (minutes === null ? null : new Date(Date.parse(turn) + minutes * 60_000));
        for (const closed of SHIFT_CLOSED) {
          const register = randomUUID();
          await admin.query("INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by, closed_at) VALUES ($1, $2, $3, $4, 'Operadora SINTETICO', 'fechado', 0, $5, 'teste:dia', $6)",
            [register, tenantId, companyId, terminal, at(SHIFT_OPENED), at(closed)]);
          const sales = SOLD.flatMap((sold) => RECORDED.map((recorded) => ({ id: randomUUID(), sold: at(sold), recorded: at(recorded)! })));
          await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status, created_at, sold_at)
            SELECT s.id, $1, $2, $3, 0, 10000, 10000, 'concluida', s.recorded, s.sold FROM jsonb_to_recordset($4::jsonb) AS s(id uuid, sold timestamptz, recorded timestamptz)`,
          [tenantId, companyId, register, JSON.stringify(sales)]);
          for (const sale of sales) {
            const { day, provenOn, movedFrom } = posSaleDayOf({ soldOfflineAt: sale.sold, recordedAt: sale.recorded, shiftOpenedAt: at(SHIFT_OPENED), shiftClosedAt: at(closed), timeZone: zone ?? HEAD_OFFICE_ZONE });
            expected.set(sale.id, { day, provenOn });
            if (movedFrom !== undefined) moved += 1;
          }
        }
      }
    }
    const { rows } = await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT ps.id::text AS id, pos_day.day::text AS day, pos_day.proven_on::text AS proven_on
      FROM public.pos_sales AS ps ${posSaleDayJoin(scope, 'America/Sao_Paulo')} WHERE ps.tenant_id = ${tenantId} AND ps.company_id = ${companyId}`));
    const found = new Map(rows.map((row) => [String(row.id), { day: String(row.day), provenOn: String(row.proven_on) }]));
    expect(found.size).toBe(ZONES.length * TURNS.length * SHIFT_CLOSED.length * SOLD.length * RECORDED.length);
    expect([...expected].filter(([id, day]) => found.get(id)?.day !== day.day || found.get(id)?.provenOn !== day.provenOn).map(([id, day]) => ({ funcao: day, sql: found.get(id) }))).toEqual([]);
    // A combinação passa mesmo pela virada: há venda que muda de dia e venda que fica no dia dela.
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(expected.size);
  });
});
