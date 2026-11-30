#!/usr/bin/env bash
set -Eeuo pipefail

candidate="${1:?candidate script path is required}"
source_backup_root="${2:-/home/ubuntu/dz23-backups}"
[[ "$(id -u)" == 0 ]] || { echo "Run as root." >&2; exit 2; }

work="$(mktemp -d /root/dz23-offsite-test.XXXXXX)"
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT

install -d -m 0700 "$work/bin" "$work/cache" "$work/credentials"
install -m 0700 "$candidate" "$work/uploader"
printf '%s\n' secret-for-contract-test > "$work/credentials/restic_password"
printf '%s\n' test-access-key > "$work/credentials/aws_access_key_id"
printf '%s\n' test-secret-key > "$work/credentials/aws_secret_access_key"

cat > "$work/bin/restic" <<'EOF'
#!/usr/bin/env bash
set -eu
case "${1:-}" in
  cat) exit 0 ;;
  snapshots) printf '[]\n' ;;
  backup) printf '{"message_type":"summary","snapshot_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n' ;;
  check) exit 0 ;;
  *) exit 9 ;;
esac
EOF
chmod 0700 "$work/bin/restic"

repository='s3:https://namespace.compat.objectstorage.region.oraclecloud.com/dz23-test'
repository_sha="$(printf %s "$repository" | sha256sum | awk '{print $1}')"
printf '%s\n' "$repository" > "$work/credentials/repository"
printf '%s\n' "$repository_sha" > "$work/credentials/repository_sha256"
chmod 0600 "$work/credentials"/*

run_candidate() {
  PATH="$work/bin:$PATH" \
  DZ23_BACKUP_ROOT="${3:-$source_backup_root}" \
  DZ23_OFFSITE_LOCK_FILE="$work/offsite.lock" \
  DZ23_BACKUP_LOCK_FILE="$work/producer.lock" \
  DZ23_CREDENTIALS_DIRECTORY="$work/credentials" \
  RESTIC_CACHE_DIR="$work/cache" \
  DZ23_RESTIC_BINARY="$work/bin/restic" \
  "$work/uploader" >/dev/null
}

run_candidate

expect_rejection() {
  local label="$1"
  if run_candidate 2>/dev/null; then
    echo "Expected rejection: $label" >&2
    exit 3
  fi
}

chmod 0640 "$work/credentials/restic_password"
expect_rejection password-mode-0640
chmod 0600 "$work/credentials/restic_password"

mv "$work/credentials/restic_password" "$work/credentials/restic_password.real"
ln -s "$work/credentials/restic_password.real" "$work/credentials/restic_password"
expect_rejection password-symlink
rm "$work/credentials/restic_password"
mv "$work/credentials/restic_password.real" "$work/credentials/restic_password"

cat > "$work/bin/restic" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  cat) exit 0 ;;
  snapshots) printf '[{"short_id":"collision"}]\n' ;;
  *) exit 9 ;;
esac
EOF
chmod 0700 "$work/bin/restic"
expect_rejection snapshot-tag-collision

cat > "$work/bin/restic" <<'EOF'
#!/usr/bin/env bash
set -eu
case "${1:-}" in
  cat) exit 0 ;;
  snapshots) printf '[]\n' ;;
  backup) printf '{"message_type":"summary","snapshot_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n' ;;
  check) exit 0 ;;
  *) exit 9 ;;
esac
EOF
chmod 0700 "$work/bin/restic"

install -d -m 0700 "$work/backups"
latest="$(find "$source_backup_root" -mindepth 1 -maxdepth 1 -type d -name '20??????T??????Z' -printf '%T@ %p\n' | sort -nr | awk 'NR == 1 { sub(/^[^ ]+ /, ""); print; exit }')"
cp -a --reflink=auto "$latest" "$work/backups/$(basename "$latest")"
sed -i '/ README.txt$/d' "$work/backups/$(basename "$latest")/SHA256SUMS"
if run_candidate unused unused "$work/backups" 2>/dev/null; then
  echo "Expected rejection: incomplete manifest" >&2
  exit 3
fi

echo "OFFSITE_SECURITY_CONTRACT=PASS"
