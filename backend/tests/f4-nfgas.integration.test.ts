import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { GasReadingsService, GasUnitsService, PostgresGasRepository, postgresGasBackend } from '../api/src/fiscal/gas/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-M6 (REQ-F4-113) no Postgres real — migração 20261210001401_f4_nfgas.sql:
 *   - unidade consumidora e leituras gravadas como dz23_app (RLS): a empresa B não lê a unidade nem a leitura da A;
 *   - CHECK das regras 520/521 (medidor/conversor) e leitura atual ≥ anterior no banco; leitura só-inserção;
 *   - o serviço grava o consumo de 4 casas lido do numeric(17,4);
 *   - o down recusa com dado (transação desfeita).
 * Dados SINTETICOS criados e apagados pelo teste.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const downPath = new URL('../api/src/database/migration/scripts/down/20261210001401_f4_nfgas.sql', import.meta.url);
const downSql = existsSync(downPath) ? readFileSync(downPath, 'utf8').replace(/\r\n/gu, '\n') : '';

const tenantId = `tenant-nfgas-${randomUUID()}`;
const companyA = `empresa-nfgas-a-${randomUUID()}`;
const companyB = `empresa-nfgas-b-${randomUUID()}`;
const A = { tenantId, companyId: companyA };
const B = { tenantId, companyId: companyB };
const PARTY = randomUUID();
const PRODUCT = randomUUID();
const SERVICE = randomUUID();
const CONTRACT = randomUUID();

type PgError = { code?: string; message?: string };

describeWithDatabase('F4-M6: unidades e leituras da NFGas no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Condomínio SINTETICO', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'produto', 'Gás SINTETICO', $4, 'dono')`,
      [PRODUCT, tenantId, companyA, `GAS-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço SINTETICO', $4, 'dono')`,
      [SERVICE, tenantId, companyA, `SERV-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 61001, $4, '2026-01-01', 'dono', 'dono', 'dono')`, [CONTRACT, tenantId, companyA, PARTY]);
  });

  afterAll(async () => {
    for (const [table, trigger] of [['fiscal_gas_readings', 'trg_fiscal_gas_readings_append_only'], ['fiscal_gas_units', 'trg_fiscal_gas_units_no_delete']] as const) {
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`).catch(() => undefined);
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.sales_contracts WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      const value = error as PgError & { cause?: PgError };
      return value.code ? value : value.cause ?? value;
    }
    throw new Error('esperava erro');
  }

  it('FIX-O15 (7): serviço do catálogo na unidade consumidora → 422 GAS_PRODUCT_NOT_GOODS (lido de catalog_items.type), nada gravado', async () => {
    const backend = postgresGasBackend(database);
    const units = new GasUnitsService({ backend, clock: { now: () => new Date('2026-12-10T12:00:00.000Z') } });
    const ctx = { ...A, actorId: 'user-SINTETICO', audit: async () => undefined };
    const refused = await units.upsert(ctx, { contractId: CONTRACT, productId: SERVICE, unitCode: 'INST-SERV', installationType: '1', consumptionClass: '03',
      classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SERV' } })
      .then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'GAS_PRODUCT_NOT_GOODS', statusCode: 422, details: { itemType: 'servico' } });
    const repository = new PostgresGasRepository();
    expect(await backend.transaction(A, (tx) => repository.findUnitByContract(tx, A, CONTRACT))).toBeNull();
    expect(await backend.transaction(A, (tx) => repository.productType(tx, A, PRODUCT))).toBe('produto');
    expect(await backend.transaction(B, (tx) => repository.productType(tx, B, PRODUCT))).toBeNull();
  });

  it('unidade e leitura na empresa A; B não lê; consumo de 4 casas do banco; CHECK e só-inserção', async () => {
    const backend = postgresGasBackend(database);
    const clock = { now: () => new Date('2026-12-10T12:00:00.000Z') };
    const ctx = { ...A, actorId: 'user-SINTETICO', audit: async () => undefined };
    const units = new GasUnitsService({ backend, clock });
    const readings = new GasReadingsService({ backend, clock });
    const { unit } = await units.upsert(ctx, { contractId: CONTRACT, productId: PRODUCT, unitCode: 'INST-0001', installationType: '1', consumptionClass: '03',
      classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' } });
    const { reading } = await readings.record(ctx, { unitId: unit.id, previousReadOn: '2026-11-01', previousDec: '1200.0000', readOn: '2026-12-01',
      currentDec: '1250.5000', correctionFactorDec: null, nextReadOn: '2027-01-02', idempotencyKey: 'leitura-integracao-SINTETICA-0001' });
    expect(reading).toMatchObject({ previousDec: '1200.0000', currentDec: '1250.5000', consumptionDec: '50.5000' });
    const repository = new PostgresGasRepository();
    expect(await backend.transaction(B, (tx) => repository.findUnit(tx, B, unit.id))).toBeNull();
    expect(await backend.transaction(B, (tx) => repository.readingsOf(tx, B, unit.id))).toEqual([]);

    expect((await errorOf(admin.query(`INSERT INTO public.fiscal_gas_units (id, tenant_id, company_id, contract_id, product_id, unit_code, installation_type,
      consumption_class, service_city_ibge, cclass, equipment_type, meter_type, meter_serial, created_by)
      VALUES ($1, $2, $3, $4, $5, 'INST-X', '1', '03', '3550308', '0100101', '1', NULL, 'MED-X', 'x')`, [randomUUID(), tenantId, companyA, CONTRACT, PRODUCT]))).code)
      .toBe('23514');
    expect((await errorOf(admin.query(`INSERT INTO public.fiscal_gas_readings (id, tenant_id, company_id, unit_id, previous_read_on, previous_value, read_on, current_value,
      next_read_on, idempotency_key_hash, request_hash, created_by)
      VALUES ($1, $2, $3, $4, '2026-12-01', 1250.5, '2027-01-02', 1200, '2027-02-01', repeat('a', 64), repeat('b', 64), 'x')`, [randomUUID(), tenantId, companyA, unit.id]))).code)
      .toBe('23514');
    expect((await errorOf(admin.query('UPDATE public.fiscal_gas_readings SET current_value = 1300 WHERE tenant_id = $1', [tenantId]))).message).toBeTruthy();
  });

  it('o down recusa com dado (transação desfeita)', async () => {
    expect(downSql).toContain('DZ23_F4_NFGAS_DOWN_HAS_ROWS');
    await admin.query('BEGIN');
    try {
      expect((await errorOf(admin.query(downSql))).message).toContain('DZ23_F4_NFGAS_DOWN_HAS_ROWS');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
