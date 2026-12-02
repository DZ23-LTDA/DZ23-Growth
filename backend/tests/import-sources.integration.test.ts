import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ImportService, postgresImportBackend } from '../api/src/imports/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F2-E2 no Postgres real (banco descartável dz23_f2_e2, como dz23_app): a planilha de outro ERP
 * passa pelo motor da E1 até o domínio — origem gravada no lote, pessoas e itens criados com o
 * lote, documento e IE traduzidos pela origem — e a empresa B não vê nada da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-e2-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));

describeWithDatabase('F2-E2: migração de outro ERP no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: ImportService<DatabaseTransaction>;

  const context = (scope = scopeA): ImportContext<DatabaseTransaction> => ({
    scope,
    actorId: 'user-e2-dono',
    audit: async (_event, transaction) => {
      expect(transaction).toBeDefined();
    },
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new ImportService(postgresImportBackend(database));
    await cleanup();
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.data_import_rows WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_batches WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.party_addresses WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.party_contacts WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
  }

  it('Conta Azul (clientes): lote com source conta_azul; PJ com razão social, fantasia, CNPJ e IE ISENTO', async () => {
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'conta-azul-clientes.csv', content: fixture('conta-azul-clientes.csv') });
    expect(preview).toMatchObject({ detectedSource: 'conta_azul', counts: { total: 2, valid: 2, invalid: 0, duplicates: 0 } });
    const batch = await admin.query('SELECT source FROM public.data_import_batches WHERE id = $1', [preview.batchId]);
    expect(batch.rows[0].source).toBe('conta_azul');

    const result = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e2-pg-conta-azul', canUpdate: () => true });
    expect(result).toMatchObject({ status: 'concluida', created: 2 });
    const rows = await admin.query(
      `SELECT name, trade_name, kind, document_kind, document_value, state_registration, import_batch_id::text AS batch
         FROM public.parties WHERE tenant_id = $1 AND company_id = $2 ORDER BY name`, [tenantId, companyA],
    );
    expect(rows.rows).toEqual([
      { name: 'Ana Azul Sintética', trade_name: null, kind: 'pf', document_kind: 'cpf', document_value: '31415926590', state_registration: null, batch: preview.batchId },
      { name: 'Padaria Azul Fictícia Ltda', trade_name: 'Padaria Azul', kind: 'pj', document_kind: 'cnpj', document_value: '27182818000129', state_registration: 'ISENTO', batch: preview.batchId },
    ]);
  });

  it('Bling (produtos): "Descrição" vira o nome, preço em numeric(14,2); empresa B não vê o lote nem os itens', async () => {
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'bling-produtos.csv', content: fixture('bling-produtos.csv') });
    expect(preview).toMatchObject({ detectedSource: 'bling', counts: { total: 2, valid: 2, invalid: 0 } });
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e2-pg-bling', canUpdate: () => true });
    const items = await admin.query(
      'SELECT sku, name, sale_price::text AS price, ncm FROM public.catalog_items WHERE tenant_id = $1 AND company_id = $2 ORDER BY sku', [tenantId, companyA],
    );
    expect(items.rows).toEqual([
      { sku: 'BL-BON-01', name: 'Boné Fictício', price: '35.00', ncm: '65050090' },
      { sku: 'BL-CAM-P', name: 'Camiseta Sintética P', price: '49.90', ncm: '61091000' },
    ]);
    await expect(service.get(scopeB, preview.batchId)).rejects.toMatchObject({ code: 'IMPORT_BATCH_NOT_FOUND' });
    const other = await service.preview(context(scopeB), { target: 'produtos', fileName: 'bling-produtos.csv', content: fixture('bling-produtos.csv') });
    expect(other.counts).toMatchObject({ valid: 2, duplicates: 0 });
  });
});
