import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PHONE_CASES } from './helpers/casos-de-telefone.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/* A leitura do telefone no banco (dz23_private.phone_keys) dá o mesmo que a do servidor (backend/shared/src/phone-numbers.ts), caso a caso. */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'TENANT_DATABASE_INTEGRATION_URL']);

describeWithDatabase('leitura do telefone no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const app = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
  beforeAll(async () => { await admin.connect(); await app.connect(); });
  afterAll(async () => { await admin.end(); await app.end(); });

  it('a tabela de casos é a mesma do servidor', async () => {
    const read = (await admin.query('SELECT t.phone, dz23_private.phone_keys(t.phone) AS keys FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS t(phone, position) ORDER BY t.position', [PHONE_CASES.map(([text]) => text)])).rows;
    expect(read.map((row: { phone: string; keys: string[] }) => [row.phone, row.keys])).toEqual(PHONE_CASES.map(([text, keys]) => [text, keys]));
    expect((await admin.query('SELECT dz23_private.phone_keys(NULL) AS keys')).rows).toEqual([{ keys: [] }]);
  });

  it('a aplicação não chama a função direto', async () => {
    await expect(app.query("SELECT dz23_private.phone_keys('11988776655')")).rejects.toMatchObject({ code: '42501' });
  });
});
