import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { importFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { buildManifestEntry } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { PAISES_BACEN_SOURCES } from '../scripts/tabelas-fiscais/converter-paises-bacen.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalReferenceSqlClient } from '../api/src/fiscal-reference/index.js';
import type { PartiesRepositoryError, PartyInput } from '../api/src/parties/index.js';

/*
 * F4 (tradutor, ONB-T16) no Postgres real — migração 20261210001383_f4_destinatario_exterior.sql:
 *   - CHECK de tipo/forma das tabelas de referência com `pais_bacen` e as colunas novas do cadastro (forma e exclusão mútua);
 *   - o importador carrega a tabela versionada (261 países) e é idempotente (transação desfeita);
 *   - o cadastro (como dz23_app, RLS) aceita o código BACEN que está na tabela vigente e recusa o que não está;
 *   - a origem da nota lê o país, o nome dele na tabela e o NIF;
 *   - o down recusa com dado.
 * A linha de país usada pelo cadastro é gravada e apagada por este teste (só se não existia): roda no grupo das tabelas
 * fiscais globais (vitest.config.cts), sem paralelismo com quem as conta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const downPath = new URL('../api/src/database/migration/scripts/down/20261210001383_f4_destinatario_exterior.sql', import.meta.url);
const downSql = existsSync(downPath) ? readFileSync(downPath, 'utf8').replace(/\r\n/gu, '\n') : '';

const tenantId = `tenant-ext-${randomUUID()}`;
const companyId = `empresa-ext-${randomUUID()}`;
const scope = { tenantId, companyId };
const COUNTRY = '2496';

type PgError = { code?: string; message?: string };

const foreignBuyer = (countryBacen: string, extra: Partial<PartyInput> = {}): PartyInput => ({
  kind: 'estrangeiro', roles: ['customer'], name: 'Buyer SINTETICO Inc', foreignTaxId: 'NIF-US 123456',
  addresses: [{ kind: 'principal', street: 'Main Street', number: '10', district: 'Downtown', city: 'New York', state: 'NY', postalCode: '10001', country: 'US', countryBacen }],
  ...extra,
});

describeWithDatabase('F4 (ONB-T16): destinatário no exterior no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const temps: string[] = [];
  let database: DatabaseService;
  let repository: DrizzlePartiesRepository;
  let insertedCountry = false;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzlePartiesRepository(database);
    const inserted = await admin.query(`INSERT INTO public.fiscal_reference_codes (code_type, code, description, valid_from, source, source_version)
      VALUES ('pais_bacen', $1, 'ESTADOS UNIDOS', '2006-01-01', 'fonte SINTETICO', 'SINTETICO-v1') ON CONFLICT DO NOTHING RETURNING code`, [COUNTRY]);
    insertedCountry = inserted.rows.length > 0;
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    if (insertedCountry) await admin.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'pais_bacen' AND code = $1 AND source_version = 'SINTETICO-v1'", [COUNTRY]);
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    throw new Error('esperava erro');
  }

  async function inRolledBack(work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await work();
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  const nested: FiscalReferenceSqlClient = {
    query: ((text: string, values?: unknown[]) => {
      const command = text.trim().toUpperCase();
      if (command === 'BEGIN') return admin.query('SAVEPOINT importador');
      if (command === 'COMMIT') return admin.query('RELEASE SAVEPOINT importador');
      if (command === 'ROLLBACK') return admin.query('ROLLBACK TO SAVEPOINT importador');
      return admin.query(text, values);
    }) as FiscalReferenceSqlClient['query'],
  };

  it('CHECK com pais_bacen; colunas novas recusam forma errada e o NIF junto do motivo', async () => {
    const defs = await admin.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_loads_type_check')");
    for (const row of defs.rows) expect(row.def).toMatch(/pais_bacen/u);
    await inRolledBack(async () => {
      const id = randomUUID();
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'estrangeiro', ARRAY['customer'], 'SINTETICO', 'u', 'u', 'u')`, [id, tenantId, companyId]);
      for (const [column, value] of [['foreign_tax_id_absence_reason', '3'], ['foreign_tax_id', 'nif com ç inválido']] as const) {
        await admin.query('SAVEPOINT caso');
        expect((await errorOf(admin.query(`UPDATE public.parties SET ${column} = $1 WHERE id = $2`, [value, id]))).code, column).toBe('23514');
        await admin.query('ROLLBACK TO SAVEPOINT caso');
      }
      expect((await errorOf(admin.query("UPDATE public.parties SET foreign_tax_id = 'X1', foreign_tax_id_absence_reason = '1' WHERE id = $1", [id]))).code).toBe('23514');
    });
  });

  it('o importador carrega a tabela de países (261 códigos) e não duplica', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-pais-int-'));
    temps.push(dir);
    const bytes = readFileSync(join(dataDir, 'pais_bacen.csv.gz'));
    writeFileSync(join(dir, 'pais_bacen.csv.gz'), bytes);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-11',
      tabelas: [buildManifestEntry('pais_bacen', bytes, PAISES_BACEN_SOURCES.pais_bacen)] }));
    await inRolledBack(async () => {
      await admin.query("DELETE FROM public.fiscal_reference_codes WHERE code_type = 'pais_bacen'");
      const first = await importFiscalReferenceDirectory(nested, dir);
      expect(first.tables.find((table) => table.type === 'pais_bacen')).toMatchObject({ rows: 261 });
      expect((await admin.query("SELECT description, valid_to::text AS valid_to FROM public.fiscal_reference_codes WHERE code_type = 'pais_bacen' AND code = '0477'")).rows[0])
        .toEqual({ description: 'ANTILHAS HOLANDESAS', valid_to: '2018-06-01' });
      const second = await importFiscalReferenceDirectory(nested, dir);
      expect(second.tables.find((table) => table.type === 'pais_bacen')).toMatchObject({ rows: 261, inserted: 0, unchanged: 261 });
    });
  });

  it('o cadastro (dz23_app) aceita o país que está na tabela vigente, recusa o que não está, e a origem da nota lê o nome do país e o NIF', async () => {
    const created = await database.withTenantScope(scope, (tx) => repository.create(tx, scope, foreignBuyer(COUNTRY), 'dono-ext'));
    expect(created).toMatchObject({ kind: 'estrangeiro', foreignTaxId: 'NIF-US 123456', addresses: [expect.objectContaining({ country: 'US', countryBacen: COUNTRY })] });
    const refused = await database.withTenantScope(scope, (tx) => repository.create(tx, scope, foreignBuyer('9998'), 'dono-ext')).then(
      () => null, (error: unknown) => error as PartiesRepositoryError);
    expect(refused).toMatchObject({ code: 'PARTY_INVALID', field: 'addresses[0].countryBacen' });
    const sources = postgresFiscalOriginSources(database);
    // F4-FIX-O8 (item 9): lida na data do fato (o nome do país é o vigente nela).
    const party = await database.withTenantScope(scope, (tx) => sources.party(tx, scope, created.id, '2026-12-11'));
    expect(party).toMatchObject({ foreignTaxId: 'NIF-US 123456', addresses: [expect.objectContaining({ countryBacen: COUNTRY, countryName: 'ESTADOS UNIDOS' })] });
  });

  it('com pessoa ou endereço com os campos novos, o down RECUSA antes de mudar qualquer coisa', async () => {
    expect(downSql.length).toBeGreaterThan(0);
    await inRolledBack(async () => {
      const refused = await errorOf(admin.query(downSql));
      expect(refused.message).toContain('DZ23_F4_EXTERIOR_DOWN_HAS_ROWS');
    });
    const columns = await admin.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('country_bacen', 'foreign_tax_id', 'foreign_tax_id_absence_reason')");
    expect(columns.rows[0]).toEqual({ n: 3 });
  });
});
