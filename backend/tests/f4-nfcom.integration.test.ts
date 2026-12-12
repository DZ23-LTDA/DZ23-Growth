import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresNfcomRepository, postgresTelecomBackend } from '../api/src/fiscal/telecom/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-M5 (REQ-F4-112) no Postgres real — migração 20261210001400_f4_nfcom.sql:
 *   - perfil da NFCom por serviço e assinante por contrato gravados como dz23_app (RLS): a empresa B não lê o da A;
 *   - CHECK do leiaute (cClass 7 dígitos, uMed, tpAssinante, terminal com UF) e FK composta para catálogo e contrato;
 *   - guarda (chave imutável, versão de 1 em 1), sem DELETE; o tipo `nfcom_cclass` nas tabelas de referência;
 *   - o down recusa com dado (transação desfeita).
 * Dados SINTETICOS criados e apagados pelo teste.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const downPath = new URL('../api/src/database/migration/scripts/down/20261210001400_f4_nfcom.sql', import.meta.url);
const downSql = existsSync(downPath) ? readFileSync(downPath, 'utf8').replace(/\r\n/gu, '\n') : '';

const tenantId = `tenant-nfcom-${randomUUID()}`;
const companyA = `empresa-nfcom-a-${randomUUID()}`;
const companyB = `empresa-nfcom-b-${randomUUID()}`;
const A = { tenantId, companyId: companyA };
const B = { tenantId, companyId: companyB };
const PARTY = randomUUID();
const PRODUCT = randomUUID();
const CONTRACT = randomUUID();

type PgError = { code?: string; message?: string; constraint?: string };

describeWithDatabase('F4-M5: cadastros da NFCom no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const repository = new PostgresNfcomRepository();

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Assinante SINTETICO', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Internet SINTETICA', $4, 'dono')`,
      [PRODUCT, tenantId, companyA, `NET-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 51001, $4, '2026-01-01', 'dono', 'dono', 'dono')`, [CONTRACT, tenantId, companyA, PARTY]);
  });

  afterAll(async () => {
    for (const table of ['fiscal_nfcom_subscribers', 'fiscal_nfcom_product_profiles']) {
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER trg_${table}_no_delete`).catch(() => undefined);
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER trg_${table}_no_delete`).catch(() => undefined);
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

  it('grava perfil e assinante na empresa A; B não lê; CHECK do leiaute recusa forma errada', async () => {
    const backend = postgresTelecomBackend(database);
    const saved = await backend.transaction(A, (tx) => repository.upsertProfile(tx, A, { productId: PRODUCT, cClass: '0801201', prepaid: false, unit: '4', fustFunttel: false },
      null, 'user-SINTETICO'));
    expect(saved).toMatchObject({ outcome: 'inserted', row: { cClass: '0801201', rowVersion: 1 } });
    const updated = await backend.transaction(A, (tx) => repository.upsertProfile(tx, A, { productId: PRODUCT, cClass: '0801101', prepaid: true, unit: '4', fustFunttel: false },
      1, 'user-SINTETICO'));
    expect(updated).toMatchObject({ outcome: 'updated', row: { cClass: '0801101', prepaid: true, rowVersion: 2 } });
    expect(await backend.transaction(A, (tx) => repository.upsertProfile(tx, A, { productId: PRODUCT, cClass: '0801101', prepaid: true, unit: '4', fustFunttel: false },
      1, 'user-SINTETICO'))).toMatchObject({ outcome: 'version_conflict' });
    await backend.transaction(A, (tx) => repository.upsertSubscriber(tx, A, { contractId: CONTRACT, subscriberCode: 'ASS-001', subscriberType: '3', serviceType: '4',
      serviceAddressCityIbge: '3550308', mainTerminal: '11999990000', mainTerminalUf: 'SP' }, null, 'user-SINTETICO'));
    expect(await backend.transaction(B, (tx) => repository.profilesByProducts(tx, B, [PRODUCT]))).toEqual([]);
    expect(await backend.transaction(B, (tx) => repository.findSubscriberByContract(tx, B, CONTRACT))).toBeNull();
    expect((await backend.transaction(A, (tx) => repository.findSubscriberByContract(tx, A, CONTRACT)))?.subscriberCode).toBe('ASS-001');

    expect((await errorOf(admin.query(`INSERT INTO public.fiscal_nfcom_product_profiles (id, tenant_id, company_id, product_id, cclass, unit, created_by)
      VALUES ($1, $2, $3, $4, '080120', '4', 'x')`, [randomUUID(), tenantId, companyA, PRODUCT]))).code).toBe('23514');
    expect((await errorOf(admin.query(`UPDATE public.fiscal_nfcom_subscribers SET main_terminal = NULL, row_version = row_version + 1 WHERE tenant_id = $1`, [tenantId]))).code)
      .toBe('23514');
    expect((await errorOf(admin.query('DELETE FROM public.fiscal_nfcom_subscribers WHERE tenant_id = $1', [tenantId]))).message).toBeTruthy();
    expect((await errorOf(admin.query('UPDATE public.fiscal_nfcom_product_profiles SET product_id = $2, row_version = row_version + 1 WHERE tenant_id = $1',
      [tenantId, randomUUID()]))).message).toMatch(/NFCOM_SETUP_KEY_IMMUTABLE|violates foreign key/u);
    const defs = await admin.query(`SELECT pg_catalog.pg_get_constraintdef(c.oid) AS def FROM pg_catalog.pg_constraint AS c
      WHERE c.conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_loads_type_check')`);
    for (const row of defs.rows) expect(row.def).toMatch(/nfcom_cclass/u);
  });

  it('o down recusa com dado (transação desfeita)', async () => {
    expect(downSql).toContain('DZ23_F4_NFCOM_DOWN_HAS_ROWS');
    await admin.query('BEGIN');
    try {
      const error = await errorOf(admin.query(downSql));
      expect(error.message).toContain('DZ23_F4_NFCOM_DOWN_HAS_ROWS');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
