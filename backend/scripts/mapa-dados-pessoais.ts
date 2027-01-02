import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { Client } from 'pg';

import { buildPersonalDataMap } from '../api/src/privacy/data-map/personal-data-map.js';

import type { CatalogColumn } from '../api/src/privacy/data-map/personal-data-map.js';

/** Gera `docs/security/mapa-de-dados-pessoais.md` do catálogo do banco (`DATABASE_MIGRATION_URL`); com `--check`, só confere. */
export const MAP_FILE = new URL('../../docs/security/mapa-de-dados-pessoais.md', import.meta.url);

/** O controle das migrações fica de fora: é do motor, não do produto. */
export async function readCatalog(client: Pick<Client, 'query'>): Promise<CatalogColumn[]> {
  return (await client.query<CatalogColumn>(`
    SELECT c.relname AS "table", a.attname AS "column", format_type(a.atttypid, NULL) AS type
      FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped
       AND c.relname <> 'schema_migrations'`)).rows;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) throw new Error('Informe DATABASE_MIGRATION_URL de um banco com todas as migrações.');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const map = buildPersonalDataMap(await readCatalog(client));
    if (map.undecided.length > 0) throw new Error(`Coluna sem decisão (é dado de pessoa?): ${map.undecided.join(', ')}`);
    if (map.withoutArea.length > 0) throw new Error(`Tabela com dado de pessoa sem finalidade: ${map.withoutArea.join(', ')}`);
    if (!process.argv.includes('--check')) await writeFile(MAP_FILE, map.markdown);
    else if ((await readFile(MAP_FILE, 'utf8')).replaceAll('\r\n', '\n') !== map.markdown) throw new Error('O mapa de dados pessoais está velho: rode npm run privacidade:mapa.');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
