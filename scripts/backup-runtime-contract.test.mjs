import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (relative) => readFile(new URL(`../${relative}`, import.meta.url), 'utf8');

test('the scheduled local pair verifier rejects incomplete or ambiguous evidence', async () => {
  const script = await read('ops/backup/dz23-verify-current-local-backups');

  assert.match(script, /fail postgres_set_missing/u);
  assert.match(script, /fail stateful_set_missing/u);
  assert.match(script, /fail backup_pair_order_invalid/u);
  assert.match(script, /manifest_has.*n == 1/su);
  assert.match(script, /wc -l < "\$postgres_set\/SHA256SUMS"\) -eq 8/u);
  assert.match(script, /fail postgres_checksum_mismatch/u);
  assert.match(script, /fail stateful_checksum_mismatch/u);
  assert.match(script, /fail stateful_symlink_present/u);
  assert.match(script, /gzip -t -- dz23-postgres\.dump\.gz/su);
  assert.match(script, /grep -c '\^backup_format=' "\$postgres_set\/README\.txt" \|\| true\) -eq 1/u);
  assert.match(script, /sed -n 's\/\^backup_format=\/\/p' "\$postgres_set\/README\.txt"\) == 4 \]\]/u);
  assert.match(script, /fail postgres_backup_format_invalid/u);
});

test('the restore rehearsal uses only labeled disposable targets and retains a compact receipt', async () => {
  const [script, unit] = await Promise.all([
    read('ops/backup/dz23-verify-current-restore-rehearsal'),
    read('ops/systemd/dz23-current-restore-rehearsal@.service'),
  ]);

  assert.match(script, /EUID != 0/u);
  assert.match(script, /coordinated-recovery-20\[0-9\]\{6\}T\[0-9\]\{6\}Z/u);
  assert.match(script, /canonical_child/u);
  assert.match(script, /backup_symlink_present/u);
  assert.match(script, /backup_hardlink_present/u);
  assert.match(script, /unsafe_lock_file/u);
  assert.match(script, /backup_file_size_out_of_bounds/u);
  assert.match(script, /sha256sum -c --quiet SHA256SUMS/u);
  assert.match(script, /sha256sum -c --quiet PAYLOAD_SHA256SUMS/u);
  assert.match(script, /docker network create --internal/u);
  assert.match(script, /isolated_network_validation_failed/u);
  assert.match(script, /com\.dz23\.restore-rehearsal/u);
  assert.match(script, /--pull never/u);
  assert.match(script, /published_ports=0/u);
  assert.match(script, /production_volumes_mounted=0/u);
  assert.match(script, /production_data_mutated=false/u);
  assert.match(script, /temporary_resources_removed=true/u);
  assert.match(script, /pg18_image=.*postgres:18-alpine/u);
  assert.match(script, /pg16_image=.*postgres:16-alpine/u);
  assert.match(script, /pg15_image=.*postgres:15-alpine/u);
  assert.match(script, /redis-check-rdb/u);
  assert.match(script, /mc mirror --overwrite/u);
  assert.match(script, /snapshots\/upload\?priority=snapshot/u);
  assert.match(script, /archive\.extractall\(target, filter='data'\)/u);
  assert.match(script, /api_image_ref_missing/u);
  assert.match(script, /api_image_archive_missing/u);
  assert.match(script, /api_image_archive_checksum/u);
  assert.match(script, /api_image_archive_gzip_invalid/u);
  assert.match(script, /gzip -dc -- "\$api_image_archive_path" \| docker load/u);
  assert.match(script, /docker image inspect "\$api_image_ref"/u);
  assert.match(script, /coolify_image=.*ghcr\.io\/coollabsio\/coolify:latest/u);
  assert.match(script, /api_image_revision_mismatch/u);
  assert.match(script, /dz23-database-security\.json/u);
  assert.match(script, /ALTER DATABASE restore OWNER TO dz23_migrator/u);
  assert.match(script, /postgres_dz23_role_security_validation_failed/u);
  assert.match(script, /NOLOGIN NOSUPERUSER NOINHERIT/u);
  assert.match(script, /NODE_ENV=production/u);
  assert.match(script, /SOFIA_ENTERPRISE_ENABLED=false/u);
  assert.match(script, /SOFIA_LLM_PROVIDER=disabled/u);
  assert.match(script, /--network "\$network_name" --network-alias api-restore/u);
  assert.match(script, /--read-only/u);
  assert.match(script, /--cap-drop ALL/u);
  assert.match(script, /api\/internal\/ready/u);
  assert.match(script, /api-internal-ready-failure\.json/u);
  assert.match(script, /isolated_api_internal_ready_transport_failed/u);
  assert.match(script, /isolated_api_internal_ready_http_status/u);
  assert.match(script, /database-runtime-contract-failure\.json/u);
  assert.match(script, /isolated_database_runtime_contract_failed/u);
  assert.match(script, /migration-run-failure\.json/u);
  assert.match(script, /isolated_migration_apply_failed/u);
  assert.match(script, /dist\/api\/src\/database\/migration\/runner\.js/u);
  assert.match(script, /isolated_migration_apply=PASS\s+runtime_database_contract_check auth_sessions/su);
  assert.match(script, /select company_ids from auth_sessions limit 0/u);
  assert.match(script, /local label query error_path\s+label=\$1\s+query=\$2\s+error_path=/su);
  assert.match(script, /isolated_migration_status=PASS/u);
  assert.match(script, /--network "\$network_name" --network-alias coolify-restore/u);
  assert.match(script, /-e DB_HOST=pg-coolify/u);
  assert.match(script, /-e REDIS_HOST=redis-coolify/u);
  assert.match(script, /source\/\.env,dst=\/var\/www\/html\/\.env,readonly/u);
  assert.match(script, /coolify-ssh-empty/u);
  assert.match(script, /\/var\/run\/docker\.sock/u);
  assert.match(script, /http:\/\/coolify-restore:8080\/api\/health/u);
  assert.match(script, /http:\/\/coolify-restore:8080\/login/u);
  assert.match(script, /isolated_coolify_controller=PASS/u);
  assert.match(script, /isolated_coolify_docker_socket_mounted=false/u);
  assert.match(script, /isolated_coolify_restored_ssh_mounted=false/u);
  assert.match(script, /sed -n 's\/\^backup_format=\/\/p' "\$pg_readme"\) == 4 \]\] \|\| fail postgres_backup_format_invalid/u);
  assert.doesNotMatch(script, /--network\s+(?:host|container:)/u);
  assert.doesNotMatch(script, /(?:^|\s)(?:-p|--publish)(?:\s|=)/mu);
  assert.doesNotMatch(script, /docker (?:system prune|volume rm)/u);
  assert.match(unit, /ExecStart=\/usr\/local\/sbin\/dz23-verify-current-restore-rehearsal coordinated-recovery-%i/u);
  assert.match(unit, /ProtectSystem=strict/u);
  assert.match(unit, /ReadOnlyPaths=\/home\/ubuntu\/dz23-backups \/home\/ubuntu\/dz23-stateful-backups \/var\/lib\/dz23-backup-recovery/u);
  assert.match(unit, /MemoryMax=8G/u);
  assert.match(unit, /TimeoutStartSec=2h/u);
});

test('the legacy server-150 verifier exposes stale, empty and aborted backup states', async () => {
  const script = await read('ops/backup/dz23-verificar-backups');

  assert.match(script, /MAX_IDADE_H=30/u);
  assert.match(script, /MIN_TAMANHO=1024/u);
  assert.match(script, /evolution\|evolution-real-\*\.dump/u);
  assert.match(script, /qdrant\|qdrant-\*\.snapshot/u);
  assert.match(script, /-mtime -2/u);
  assert.match(script, /dump-vazio/u);
  assert.match(script, /ABORTADO:/u);
  assert.match(script, /checksum-divergente/u);
  assert.match(script, /restore-test/u);
});

test('the unmanaged producer retains the last good set until a complete upload succeeds', async () => {
  const script = await read('ops/backup/dz23-backup-nao-gerenciados');

  assert.match(script, /ABORTADO: apenas \$\{LIVRE\}GB livres \(mínimo 55GB\)/u);
  assert.match(script, /EVOLUTION_DB_CONTAINER is required/u);
  assert.match(script, /QDRANT_CORE_COMPOSE_PROJECT is required/u);
  assert.match(script, /MINIO_VOLUME_PATH is required/u);
  assert.match(script, /enviar_r2 "\$out"/u);
  assert.match(script, /R2 FALHOU/u);
  assert.match(script, /if \[ "\$RESULTADO" -eq 0 \]; then\s+limpar_retencao_local/su);
  assert.match(script, /exit "\$RESULTADO"/u);
  assert.doesNotMatch(script, /docker system prune|docker volume rm/u);
  assert.doesNotMatch(script, /(?:CONTAINER|COMPOSE_PROJECT|APPLICATION_ID)=\$\{[^}]+:-[a-z0-9]{20,}/u);
});

test('the streaming R2 uploader validates a stable regular source and remote HEAD', async () => {
  const uploader = await read('ops/backup/r2put.py');

  assert.match(uploader, /CHUNK_SIZE = 8 \* 1024 \* 1024/u);
  assert.match(uploader, /O_NOFOLLOW/u);
  assert.match(uploader, /st_nlink != 1/u);
  assert.match(uploader, /arquivo mudou durante o upload/u);
  assert.match(uploader, /sent != before\.st_size/u);
  assert.match(uploader, /request\("HEAD", object_key\)/u);
});

test('systemd orders and bounds the daily backup chain', async () => {
  const [coordinator, coordinatorTimer, offsite, offsiteTimer, current, currentTimer, unmanagedTimer, verifierTimer] = await Promise.all([
    read('ops/systemd/dz23-coordinated-backup.service'),
    read('ops/systemd/dz23-coordinated-backup.timer'),
    read('ops/systemd/dz23-backup-offsite.service'),
    read('ops/systemd/dz23-backup-offsite.timer'),
    read('ops/systemd/dz23-current-backup-verify.service'),
    read('ops/systemd/dz23-current-backup-verify.timer'),
    read('ops/systemd/dz23-backup-nao-gerenciados.timer'),
    read('ops/systemd/dz23-verificar-backups.timer'),
  ]);

  assert.match(coordinator, /ExecStart=\/usr\/local\/sbin\/dz23-coordinated-backup/u);
  assert.match(coordinator, /ProtectSystem=strict/u);
  assert.match(coordinator, /ReadWritePaths=\/var\/lib\/dz23-backup-recovery \/run\/lock/u);
  assert.match(coordinator, /TimeoutStartSec=3h/u);
  assert.match(coordinatorTimer, /OnCalendar=\*-\*-\* 03:20:00 America\/Sao_Paulo/u);
  assert.match(coordinatorTimer, /RandomizedDelaySec=10m/u);
  assert.match(coordinatorTimer, /Persistent=true/u);
  assert.match(offsite, /After=network-online\.target dz23-postgres-backup\.service dz23-stateful-backup\.service/u);
  assert.match(offsite, /DZ23_RESTIC_BINARY=\/usr\/local\/libexec\/dz23-restic-bounded/u);
  assert.match(offsite, /MemoryMax=2G/u);
  assert.match(offsiteTimer, /OnCalendar=\*-\*-\* 06:00:00 America\/Sao_Paulo/u);
  assert.match(current, /ReadOnlyPaths=\/home\/ubuntu\/dz23-backups \/home\/ubuntu\/dz23-stateful-backups/u);
  assert.match(currentTimer, /OnCalendar=\*-\*-\* 05:00:00 America\/Sao_Paulo/u);
  assert.match(unmanagedTimer, /OnCalendar=\*-\*-\* 04:20:00/u);
  assert.match(verifierTimer, /OnCalendar=\*-\*-\* 06:00:00/u);
});

test('the erasure log leaves the server every five minutes and never restarts silently', async () => {
  const [script, service, timer] = await Promise.all([
    read('ops/backup/dz23-registro-apagamentos'),
    read('ops/systemd/dz23-registro-apagamentos.service'),
    read('ops/systemd/dz23-registro-apagamentos.timer'),
  ]);

  assert.match(script, /set -Eeuo pipefail/u);
  assert.match(script, /flock -n 9/u);
  assert.match(script, /! -f "\$dir\/\$log" && "\$\{1:-\}" != --primeira-vez/u);
  assert.match(script, /privacy-erasures\.js exportar --arquivo/u);
  // Quem confere a frase é o comando: o roteiro só a repassa, e nunca junto com o encerramento.
  assert.match(script, /--primeira-vez\) closing=\(\); first=\(--primeira-vez "\$\{2:-sem frase\}"\)/u);
  assert.match(script, /--retomar\) closing=\(\); first=\(--retomar "\$\{2:-sem frase\}"\)/u);
  assert.match(script, /--encerrar\) closing=\(--encerrar\); first=\(\)/u);
  // O encerramento só vale se esta execução exportou de verdade: com outra em curso, recusa em vez de sair calada.
  assert.match(script, /--encerrar\) closing=\(--encerrar\)/u);
  assert.match(script, /exportar --arquivo "\$work\/\$log" "\$\{closing\[@\]\}" "\$\{first\[@\]\}"/u);
  assert.match(script, /if ! flock -n 9; then\n\s+\(\( \$\{#closing\[@\]\} == 0 \)\) \|\| fail/u);
  assert.match(script, /registro-de-apagamentos\/\$day\/\$file/u);
  assert.ok(script.indexOf('exportar --arquivo') < script.indexOf('mv -f --'));
  // Toda parada diz no registro do sistema qual conferência falhou.
  assert.match(script, /trap 'fail "[^']*\$LINENO[^']*"' ERR/u);
  for (const check of ['root', 'a pasta', '0700', 'contêiner', 'registro anterior']) assert.match(script, new RegExp(`fail "[^\n]*${check}`, 'u'));
  assert.doesNotMatch(script, /^\s*(?:\[\[.*\]\]|\(\(.*\)\))\s*$/mu);
  assert.match(service, /EnvironmentFile=\/etc\/dz23-backup\/r2\.env/u);
  assert.match(service, /StateDirectoryMode=0700/u);
  assert.match(service, /ProtectSystem=strict/u);
  assert.match(timer, /OnCalendar=\*:0\/5/u);
});

test('the coordinator creates one bounded and exact offsite recovery unit', async () => {
  const script = await read('ops/backup/dz23-coordinated-backup');

  assert.match(script, /capture\|--reuse-current/u);
  assert.match(script, /flock -n 9/u);
  assert.match(
    script,
    /dz23-postgres-backup\.service dz23-stateful-backup\.service \\\s+dz23-current-backup-verify\.service dz23-backup-offsite\.service \\\s+dz23-backup-legacy137-capsule-restic\.service/su,
  );
  assert.match(script, /dz23-verify-current-local-backups/u);
  assert.match(script, /pg_start_ns=\$\(date -u \+%s%N\)/u);
  assert.match(script, /stateful_exit_ns=\$\(date -u \+%s%N\)/u);
  assert.match(script, /offsite_log=\$\(journalctl.*--since "@\$service_started_epoch"\)/u);
  assert.match(script, /legacy137_log=\$\(journalctl.*--since "@\$service_started_epoch"\)/u);
  assert.doesNotMatch(script, /InvocationID/u);
  assert.match(script, /if \[\[ "\$mode" == --reuse-current \]\]/u);
  assert.match(script, /stat -Lc '%Y'.*SHA256SUMS/su);
  assert.match(script, /journalctl.*dz23-backup-offsite\.service -n 100/u);
  assert.match(script, /stateful_start_ns >= pg_exit_ns/u);
  assert.match(script, /capture_span_seconds <= max_span_seconds/u);
  assert.match(script, /producer_gap_seconds <= 5/u);
  assert.match(script, /offsite_postgres.*==.*postgres_id/su);
  assert.match(script, /offsite_stateful.*==.*stateful_id/su);
  assert.match(script, /legacy137_status.*== PASS/su);
  assert.match(script, /legacy137_capsule_offsite=PASS/u);
  assert.match(script, /docker image save "\$api_image" \| gzip -n -c/u);
  assert.match(script, /api_image_ref=\$api_image/u);
  assert.match(script, /api_image_archive=api-image\.tar\.gz/u);
  assert.match(script, /api_image_archive_sha256=\$api_image_archive_sha/u);
  assert.match(script, /api_image_archive_bytes=\$api_image_archive_bytes/u);
  assert.match(script, /DZ23_COORDINATED_RECOVERY=PASS/u);
  assert.match(script, /bounded_recovery_unit=true/u);
  assert.doesNotMatch(script, /coordinated-recovery-20\?\?\?\?\?\?T\?\?\?\?\?\?Z.*rm -rf/su);
  assert.match(script, /production_data_mutated=false/u);
  assert.match(script, /atomic_cross_service_snapshot=false/u);
  assert.doesNotMatch(script, /docker system prune|docker volume rm/u);
});

test('tracked backup programs contain no embedded credential values', async () => {
  const sources = await Promise.all([
    'ops/backup/dz23-postgres-backup',
    'ops/backup/dz23-stateful-backup',
    'ops/backup/dz23-backup-offsite-restic',
    'ops/backup/dz23-backup-nao-gerenciados',
    'ops/backup/dz23-verificar-backups',
    'ops/backup/dz23-verify-current-local-backups',
    'ops/backup/dz23-verify-current-restore-rehearsal',
    'ops/backup/dz23-coordinated-backup',
    'ops/backup/dz23-registro-apagamentos',
    'ops/backup/dz23-backup-legacy137-capsule-restic',
    'ops/backup/dz23-verify-legacy137-capsule-restic',
    'ops/backup/dz23-legacy137-capsule-manifest.py',
    'ops/backup/r2.py',
    'ops/backup/r2put.py',
  ].map(read));
  const combined = sources.join('\n');

  assert.doesNotMatch(combined, /sbp_[A-Za-z0-9_-]{20,}/u);
  assert.doesNotMatch(combined, /sk-[A-Za-z0-9_-]{20,}/u);
  assert.doesNotMatch(combined, /AKIA[0-9A-Z]{16}/u);
  assert.doesNotMatch(combined, /BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/u);
});

test('retention is disabled by default and requires an explicit operator setting', async () => {
  const [postgres, stateful, unmanaged, legacy] = await Promise.all([
    read('ops/backup/dz23-postgres-backup'),
    read('ops/backup/dz23-stateful-backup'),
    read('ops/backup/dz23-backup-nao-gerenciados'),
    read('ops/backup/dz23-backup-legacy137-capsule-restic'),
  ]);

  assert.match(postgres, /DZ23_BACKUP_RETENTION_DAYS:-0/u);
  assert.match(stateful, /DZ23_STATEFUL_BACKUP_RETENTION_DAYS:-0/u);
  assert.match(unmanaged, /DZ23_UNMANAGED_BACKUP_RETENTION_DAYS:-0/u);
  assert.match(unmanaged, /if \[ "\$RETENCAO_LOCAL_DIAS" -eq 0 \]/u);
  assert.match(legacy, /DZ23_LEGACY137_RETENTION_MODE:-disabled/u);
  assert.match(legacy, /if \[\[ "\$retention_mode" == explicit \]\]/u);
});

test('legacy 137 capsule backup is content-bound, retained and restorable in isolation', async () => {
  const [backup, restore, manifest, backupUnit, restoreUnit] = await Promise.all([
    read('ops/backup/dz23-backup-legacy137-capsule-restic'),
    read('ops/backup/dz23-verify-legacy137-capsule-restic'),
    read('ops/backup/dz23-legacy137-capsule-manifest.py'),
    read('ops/systemd/dz23-backup-legacy137-capsule-restic.service'),
    read('ops/systemd/dz23-verify-legacy137-capsule-restic@.service'),
  ]);

  assert.match(backup, /--initialize-manifest/u);
  assert.match(backup, /legacy137-tree-\$tree_sha256/u);
  assert.match(backup, /--tag legacy137-complete-v1/u);
  assert.match(backup, /required\.issubset/u);
  assert.match(backup, /retention_mode=.*:-disabled/u);
  assert.match(backup, /if \[\[ "\$retention_mode" == explicit \]\]/u);
  assert.match(backup, /DZ23_LEGACY137_CAPSULE_BACKUP=PASS/u);
  assert.match(backup, /check --read-data-subset=5%/u);
  assert.doesNotMatch(backup, /restic init|\bprune\b/u);
  assert.doesNotMatch(backup, /--exclude-caches/u);
  assert.match(restore, /restore "\$snapshot_id" --target "\$restore_root"/u);
  assert.match(restore, /full_tree_byte_verification=PASS/u);
  assert.match(restore, /restored_payload_removed=true/u);
  assert.match(manifest, /stat\.S_ISLNK/u);
  assert.match(manifest, /st_nlink != 1/u);
  assert.match(manifest, /capsule symlink escapes the root/u);
  assert.match(backupUnit, /ProtectSystem=strict/u);
  assert.match(backupUnit, /ProtectHome=read-only/u);
  assert.match(restoreUnit, /ProtectHome=true/u);
  assert.match(restoreUnit, /ExecStart=\/usr\/local\/sbin\/dz23-verify-legacy137-capsule-restic %i/u);
});

test('backup format 4 carries no artifact, service, volume or variable of the removed automation (DEC-33)', async () => {
  const { readdir } = await import('node:fs/promises');
  const forbidden = new RegExp(['n', '8n'].join(''), 'iu');
  const roots = ['ops/backup', 'infra/backup'];
  const offenders = [];
  for (const root of roots) {
    for (const name of await readdir(new URL(`../${root}/`, import.meta.url))) {
      const text = await read(`${root}/${name}`);
      if (forbidden.test(text) || forbidden.test(name)) offenders.push(`${root}/${name}`);
    }
  }
  for (const script of ['scripts/ops-evidence-preflight.mjs', 'scripts/go-live-preflight.mjs', 'scripts/go-live-validate.mjs', 'scripts/dr-readiness-smoke.mjs']) {
    if (forbidden.test(await read(script))) offenders.push(script);
  }
  assert.deepEqual(offenders, []);
});
