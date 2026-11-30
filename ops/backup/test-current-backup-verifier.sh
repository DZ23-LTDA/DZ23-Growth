#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
verifier=$script_dir/dz23-verify-current-local-backups
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT

postgres_root=$fixture/postgres
stateful_root=$fixture/stateful
postgres_set=$postgres_root/20261011T010000Z
stateful_set=$stateful_root/20261011T020000Z
mkdir -p "$postgres_set" "$stateful_set/minio/dz23-storage" \
  "$stateful_set/minio/dz23-validation" "$stateful_set/qdrant" "$stateful_set/redis"

printf 'fixture\nbackup_format=4\n' > "$postgres_set/README.txt"
printf '{"format":1}\n' > "$postgres_set/dz23-role-security.json"
printf '{"format":1,"database_owner":"dz23_migrator","acl":[]}\n' > "$postgres_set/dz23-database-security.json"
printf 'CREATE ROLE fixture NOLOGIN;\n' > "$postgres_set/dz23-required-roles.sql"
for artifact in dz23-postgres.dump.gz dz23-schema-security.dump.gz \
  evolution-postgres.dump.gz coolify-postgres.dump.gz; do
  printf 'fixture-%s\n' "$artifact" | gzip -9 > "$postgres_set/$artifact"
done
(
  cd "$postgres_set"
  sha256sum --text README.txt dz23-postgres.dump.gz dz23-schema-security.dump.gz \
    evolution-postgres.dump.gz coolify-postgres.dump.gz \
    dz23-required-roles.sql dz23-role-security.json dz23-database-security.json > SHA256SUMS
)

printf 'object\n' > "$stateful_set/minio/dz23-storage/object"
printf 'validation\n' > "$stateful_set/minio/dz23-validation/object"
printf 'snapshot\n' > "$stateful_set/qdrant/collection.snapshot"
printf 'redis\n' > "$stateful_set/redis/dz23.rdb"
printf 'redis\n' > "$stateful_set/redis/coolify.rdb"
printf 'redis\n' > "$stateful_set/redis/evolution.rdb"
printf 'coolify\n' | gzip -9 > "$stateful_set/coolify-config.tar.gz"
cat > "$stateful_set/README.txt" <<'EOF'
minio_storage_objects=1
minio_validation_objects=1
qdrant_collections=1
coolify_config_files=1
EOF
(
  cd "$stateful_set"
  find minio qdrant redis -type f -print | sort \
    | while IFS= read -r artifact; do sha256sum --text "$artifact"; done > PAYLOAD_SHA256SUMS
  sha256sum --text coolify-config.tar.gz >> PAYLOAD_SHA256SUMS
  sha256sum --text README.txt PAYLOAD_SHA256SUMS > SHA256SUMS
)

complete=$($verifier "$postgres_root" "$stateful_root" 20261011)
[[ $complete == DZ23_CURRENT_BACKUPS=PASS* ]]

printf 'tampered\n' >> "$postgres_set/README.txt"
if $verifier "$postgres_root" "$stateful_root" 20261011 >"$fixture/tamper.out" 2>&1; then
  echo 'tampered fixture was accepted' >&2
  exit 1
fi
grep -q 'reason=postgres_checksum_mismatch' "$fixture/tamper.out"

# A set in a retired format (here 3) is rejected even with matching checksums (DEC-33).
sed -i 's/^backup_format=4$/backup_format=3/; /^tampered$/d' "$postgres_set/README.txt"
(
  cd "$postgres_set"
  sha256sum --text README.txt dz23-postgres.dump.gz dz23-schema-security.dump.gz \
    evolution-postgres.dump.gz coolify-postgres.dump.gz \
    dz23-required-roles.sql dz23-role-security.json dz23-database-security.json > SHA256SUMS
)
if $verifier "$postgres_root" "$stateful_root" 20261011 >"$fixture/format.out" 2>&1; then
  echo 'retired backup format was accepted' >&2
  exit 1
fi
grep -q 'reason=postgres_backup_format_invalid' "$fixture/format.out"

printf 'BACKUP_PAIR_FIXTURE=PASS\n'
