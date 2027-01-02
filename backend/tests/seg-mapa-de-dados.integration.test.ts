import { readFile } from 'node:fs/promises';

import { Client } from 'pg';
import { expect, it } from 'vitest';

import { buildPersonalDataMap } from '../api/src/privacy/data-map/personal-data-map.js';
import { MAP_FILE, readCatalog } from '../scripts/mapa-dados-pessoais.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('mapa de dados pessoais e o esquema do banco', () => {
  it('toda coluna tem decisão, toda tabela com dado de pessoa tem finalidade, e o arquivo é o que o banco tem hoje', async () => {
    const client = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
    await client.connect();
    try {
      const map = buildPersonalDataMap(await readCatalog(client));
      expect(map.undecided, 'é dado de pessoa? diga em personal-data-map.ts').toEqual([]);
      expect(map.withoutArea, 'para que a tabela guarda dado de pessoa? diga em personal-data-map.ts').toEqual([]);
      expect((await readFile(MAP_FILE, 'utf8')).replaceAll('\r\n', '\n'), 'rode npm run privacidade:mapa').toBe(map.markdown);
    } finally {
      await client.end();
    }
  });
});
