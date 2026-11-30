import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const scriptUrl = new URL('../ops/backup/dz23-postgres-backup', import.meta.url);

test('automated backup binds evidence to the running release and schema', async () => {
  const script = await readFile(scriptUrl, 'utf8');

  assert.match(script, /build_sha=\$build_sha/u);
  assert.match(script, /migration_count=\$migration_count/u);
  assert.match(script, /\^\[0-9a-f\]\{40\}\$/u);
  assert.match(script, /select count\(\*\) from public\.schema_migrations/u);
  assert.match(script, /EVOLUTION_DB_CONTAINER:\?EVOLUTION_DB_CONTAINER is required/u);
  assert.match(script, /COOLIFY_DB_CONTAINER:\?COOLIFY_DB_CONTAINER is required/u);
  assert.match(script, /evolution_table_count=\$evolution_table_count/u);
  assert.match(script, /coolify_table_count=\$coolify_table_count/u);
  assert.match(script, /^backup_format=4$/mu);
  assert.match(script, /sha256sum dz23-postgres\.dump\.gz evolution-postgres\.dump\.gz coolify-postgres\.dump\.gz dz23-required-roles\.sql README\.txt dz23-schema-security\.dump\.gz dz23-role-security\.json dz23-database-security\.json > SHA256SUMS/u);
  // DEC-33 (F0-B6): o formato 4 não tem banco nem variável da automação removida.
  assert.doesNotMatch(script, new RegExp(['n', '8n'].join(''), 'iu'));
});

test('automated backup remains fail-closed and preserves immutable destinations', async () => {
  const script = await readFile(scriptUrl, 'utf8');

  assert.match(script, /set -Eeuo pipefail/u);
  assert.match(script, /flock -n/u);
  assert.match(script, /\.partial-\$stamp/u);
  assert.match(script, /mv -- "\$partial" "\$destination"/u);
  assert.doesNotMatch(script, /POSTGRES_PASSWORD|DATABASE_URL/u);
  assert.doesNotMatch(script, /docker volume rm|docker system prune/u);
});
