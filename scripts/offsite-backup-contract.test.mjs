import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const scriptUrl = new URL('../ops/backup/dz23-backup-offsite-restic', import.meta.url);

test('offsite backup is encrypted, immutable-source and release-bound', async () => {
  const script = await readFile(scriptUrl, 'utf8');

  assert.match(script, /CREDENTIALS_DIRECTORY/u);
  assert.match(script, /assert_root_only_file.*credential/u);
  assert.match(script, /AWS_SECRET_ACCESS_KEY/u);
  assert.match(script, /DZ23_RESTIC_BINARY/u);
  assert.match(script, /Restic binary must be root-owned/u);
  assert.match(script, /sha256sum -c SHA256SUMS/u);
  assert.match(script, /gzip -t/u);
  assert.match(script, /build-\$build_sha/u);
  assert.match(script, /migrations-\$migration_count/u);
  assert.match(script, /"\$restic_binary" check/u);
  assert.match(script, /8#\$mode & 077/u);
  assert.match(script, /uid" == 0/u);
  assert.match(script, /links" == 1/u);
  assert.match(script, /EXPECTED_REPOSITORY_SHA256/u);
  // DEC-33 (F0-B6): só o formato 4 (sem a automação removida) é aceito; não há conjunto real em formato antigo.
  assert.match(script, /backup_format=4\) format=4 ;;/u);
  assert.doesNotMatch(script, /backup_format=[123]\)/u);
  assert.match(
    script,
    /expected_manifest=\(README\.txt coolify-postgres\.dump\.gz dz23-database-security\.json dz23-postgres\.dump\.gz dz23-required-roles\.sql dz23-role-security\.json dz23-schema-security\.dump\.gz evolution-postgres\.dump\.gz\)/u,
  );
  assert.match(script, /SHA256SUMS must bind exactly the 8 artifacts required by backup format 4\./u);
  assert.match(script, /expected_root = \{'README\.txt', 'SHA256SUMS', 'PAYLOAD_SHA256SUMS', 'minio', 'qdrant', 'redis',\s+'coolify-config\.tar\.gz'\}/u);
  assert.match(script, /expected_payload = \{'coolify-config\.tar\.gz'\}/u);
  assert.doesNotMatch(script, new RegExp(['n', '8n'].join(''), 'iu'));
  assert.match(script, /flock -s -n 8/u);
  assert.match(script, /read-data-subset=5%/u);
  assert.match(script, /snapshot tag collision requires manual content verification/u);
  assert.doesNotMatch(script, /EnvironmentFile/u);
  assert.doesNotMatch(script, /restic init|restic forget|restic prune/u);
});

test('offsite backup does not expose or mutate backup artifacts', async () => {
  const script = await readFile(scriptUrl, 'utf8');

  assert.match(script, /set -Eeuo pipefail/u);
  assert.match(script, /flock -n/u);
  assert.doesNotMatch(script, /cat .*PASSWORD|echo .*SECRET|rm -rf/u);
  assert.doesNotMatch(script, />\s*"?\$latest/u);
});
