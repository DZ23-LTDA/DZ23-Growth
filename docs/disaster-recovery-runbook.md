# DZ23 Disaster Recovery and Deploy Reproduction Runbook

Scope: recover DZ23 from a deploy/runtime failure or data-loss incident without
printing secrets, deleting resources or restoring over production by default.
This runbook consolidates the existing infra, backup, Coolify and go-live
runbooks into one operator path. All evidence must be collected without secrets.

## Safety Rules

- Do not restore into production unless an incident owner explicitly approves
  the target backup, RPO, RTO, data-loss window and maintenance window.
- Do not run destructive restore, `DROP`, `TRUNCATE`, volume deletion, bucket
  deletion, Coolify project deletion or secret rotation as part of this
  runbook.
- Do not print `.env`, database URLs, object storage keys, JWT secrets,
  provider tokens, cookies, webhook payloads, customer data or QR artifacts.
- Use isolated restore targets whose names include `restore-test` or temporary
  Postgres containers with no published ports.
- Keep Auth, Billing, Sofia and Frontend behavior unchanged during DR evidence
  collection. Application rollback is allowed only through the approved deploy
  path and must not be confused with database rollback.

## Source Documents

- `docs/infra-backup-observability-runbook.md`: canonical command library for
  backup artifact checks, isolated database restore rehearsal, volume/object
  evidence and observability evidence.
- `docs/coolify-redeploy-recovery-runbook.md`: Coolify compose recovery when a
  deployment is finalized but the expected API container is missing or exited.
- `docs/deploy-3980fa8-readiness-runbook.md`: deploy ordering, migration gates
  and rollback cautions for schema-changing releases.
- `scripts/go-live-validate.mjs`: final gate requiring sanitized
  `DR_RESTORE_REHEARSAL_AT`, `DR_RESTORE_REHEARSAL_SCOPES` and
  `DR_RESTORE_REHEARSAL_ARTIFACT`.
- `scripts/ops-evidence-preflight.mjs`: non-secret evidence collector for
  public readiness, runtime diagnostics, backup artifacts and DR attestation.

## Assets and Recovery Priority

| Component | Recovery source | Non-destructive evidence | Recovery note |
| --- | --- | --- | --- |
| PostgreSQL DZ23 | `<pasta-das-copias>/<timestamp>/dz23-postgres.dump.gz` | `SHA256SUMS`, `gzip -t`, isolated restore, table/migration counts | Restore to isolated Postgres first; production restore requires incident approval. |
| Redis | Coolify/container volume or rebuild from transient state | container status, volume/path inventory | Treat as cache/queue unless operations documents durable job requirements. |
| MinIO | MinIO/S3 volume or object backup | container status, volume/path, isolated copy or bucket/object counts without contents | Never print access key, secret key, bucket policy or object payload. |
| Qdrant | Qdrant volume backup or rebuild from source data | container status, volume/path, isolated copy or rebuild plan/RTO | If rebuild-only, record expected rebuild duration and source of truth. |
| Ollama | model cache volume or model re-pull plan | model names/sizes only, cache volume/path | Include model download time in RTO when re-pull is used. |
| Coolify state | Coolify DB/Redis volumes plus application compose/env-backup files | file names, timestamps and sizes only | Never paste env backup contents. |

## Normal Backup Check

Use read-only backup checks before every release claim:

```bash
ssh <servidor> "latest=\$(sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); echo \"latest=\$latest\"; cd \"\$latest\" && sha256sum -c SHA256SUMS"
ssh <servidor> "latest=\$(sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); for f in \"\$latest\"/*.dump.gz; do gzip -t \"\$f\" && echo \"gzip_ok \$(basename \"\$f\")\"; done"
```

Expected result:

- latest backup directory is identified;
- `SHA256SUMS` passes;
- all dump files pass `gzip -t`;
- no secret or dump content is printed.

## Isolated Restore Rehearsal

Database restore evidence is valid only when it restores into an isolated
target. Use the command pattern in
`docs/infra-backup-observability-runbook.md#restore-rehearsal-command-pattern`.

Minimum pass criteria:

- DZ23 dump restores with exit code `0`;
- restored DZ23 migration count matches the backup line being claimed;
- os apagamentos foram refeitos com código de saída `0` (seção seguinte);
- temporary restore containers are removed after validation.

Do not treat an old successful restore as current for a later schema-changing
release. A new migration requires a fresh backup or a documented launch risk.

## Refazer os apagamentos antes de abrir

Uma cópia de segurança traz de volta o que foi apagado depois dela. Nenhum banco
restaurado atende ninguém antes de os apagamentos serem refeitos e conferidos.

Antes de uma parada planejada, com o sistema já fechado (público, API e rotinas) e
o banco no ar: desligue o `dz23-registro-apagamentos.timer` e rode
`dz23-registro-apagamentos --encerrar`, com o contêiner da API de pé e sem acesso
de ninguém. É isso que prova que o registro vai até a parada. O timer ligado
depois disso tira o encerramento.

1. Deixe o sistema fechado: sem acesso do público e sem rotinas. Anote a hora em
   que o sistema antigo parou de gravar (ISO 8601, com o fuso).
2. Pare o `dz23-registro-apagamentos.timer`. Traga a cópia mais nova, guardada
   fora do servidor, de `apagamentos.jsonl` e `apagamentos.jsonl.cabeca.json`
   (pasta `registro-de-apagamentos/<dia>/`), as duas para o mesmo lugar. Nunca
   comece um registro novo sobre um banco restaurado: `exportar` recusa sem
   `--primeira-vez`, e `reaplicar` recusa registro começado depois da parada.
3. Restaure o banco e aplique as migrações. Prefira reconstruir o índice da Sofia
   a partir dos dados em vez de restaurar o antigo.
4. Com o ambiente da API (banco, armazenamento, memória da Sofia) e a
   `DATABASE_MIGRATION_URL`, rode na imagem da API, com a mesma
   `PRIVACY_ERASURE_LOG_KEY` do sistema que exportou (ela fica no cofre):

```bash
npm run privacy:erasures -- conferir --arquivo <pasta>/apagamentos.jsonl
npm run privacy:erasures -- reaplicar --arquivo <pasta>/apagamentos.jsonl --parou-em 2026-12-26T18:30:00-03:00
```

5. Abra o sistema só com o código de saída `0`. O código `2` diz o que ainda está
   guardado e por quê, ou por que o registro não serve; o `1`, que o registro
   falta, está estragado ou a execução falhou. Resolva e repita: o comando pode
   ser rodado de novo.
6. O registro diz de que sistema é. Registro vazio, de outro sistema ou com menos
   apagamentos do que o próprio banco conhece é recusado antes de gravar qualquer
   coisa: procure o arquivo certo.
7. Sem o encerramento (o servidor caiu, por exemplo), com encerramento anterior à
   parada ou com data mais de 5 minutos no futuro, o comando recusa. Confira por
   outro meio os pedidos feitos depois da última exportação, refaça cada um e
   repita com `--janela-conferida "<nome de quem conferiu>"`. A hora que vale é a do
   banco; quem decide é o número do último apagamento, não a data.
8. Usou o registro errado primeiro (um mais antigo, por exemplo)? Quando o banco
   já tem o que o registro certo não tem, o comando diz que ele começou a ser
   refeito com outro registro e não faz mais nada.
   Então: a) deixe o sistema fechado; b) restaure a cópia de segurança de novo, a
   mesma do passo 3, e aplique as migrações; c) separe o registro certo, o último
   exportado, e tire o errado da pasta; d) rode `conferir` e `reaplicar` com ele.
   Não rode `exportar` antes disso.
9. Rode `privacy:erasures -- exportar` uma vez à mão e só então ligue o timer.

O registro é assinado com `PRIVACY_ERASURE_LOG_KEY`, que só existe no ambiente da
API e no cofre. Linha a menos, número, data ou encerramento mudados à mão são
recusados mesmo com a cabeça refeita. Limite: quem é root no servidor em uso tem o
arquivo e a chave; contra ele valem as cópias de fora, uma pasta por dia. Para
trocar a chave, guarde o arquivo atual e comece outro com
`--primeira-vez "este banco está em uso e não veio de uma cópia"`, nunca sobre uma
cópia restaurada. Ao ligar a chave pela
primeira vez, faça o mesmo: registro sem assinatura não é aceito com ela.

O registro é dado pessoal pseudonimizado: identificadores, sem nome nem contato.
Só o root no servidor (pasta 0700, arquivos 0600) e quem cuida das cópias podem
lê-lo, só para refazer apagamentos, enquanto existir uma cópia que possa trazer o
dado de volta.

Instalação: `ops/backup/dz23-registro-apagamentos` vai para `/usr/local/sbin/`, as
unidades de `ops/systemd/` para `/etc/systemd/system/`. No arquivo de ambiente da
unidade, defina `R2_UPLOADER` (o programa que envia a cópia para fora) e
`DZ23_API_CONTAINER_FILTER` (como achar o contêiner da API, no formato de
`docker ps --filter`). Rode uma vez à mão com `--primeira-vez` e a frase
acima, e depois ligue o timer. Uma rodada que falhou aparece em `systemctl --failed`.

## Volume and Object Restore Evidence

Before claiming full DR coverage, rehearse or explicitly block each persistent
state component:

- MinIO object storage;
- Qdrant vector storage;
- Ollama model cache;
- Coolify DB/Redis state and compose/env backup inventory;
- Uptime/status service volume if it owns monitors or public status pages.

Restore-test volumes must be isolated and named with `restore-test`. Record
only counts, paths, sizes, timestamps, hashes and component status.

## Deploy Reproduction

To reproduce the deployed runtime without changing business logic:

1. Confirm the intended Git SHA and Coolify deployment record.
2. Confirm the API/frontend containers and images match the intended release.
3. Run public readiness checks:

```bash
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
```

4. Run runtime checks inside the deployed API container only when an operator
   shell is approved:

```bash
npm run production:check
npm run db:migration:status
npm run infra:diagnostics
npm run security:runtime-inventory
```

5. If Coolify finalized a deploy but the API container is missing or exited,
   use `docs/coolify-redeploy-recovery-runbook.md`. Do not edit compose or env
   files as part of recovery.

## Rollback Policy

- Application rollback: redeploy the last known-good API/frontend image through
  the approved Coolify/deploy process, then rerun public and runtime gates.
- Database rollback: not a normal deploy rollback. It requires incident owner
  approval and explicit RPO/RTO/data-loss acknowledgement.
- Schema-changing releases: use migration status and forward fixes first. A
  destructive production restore is a last resort.

## Readiness Smoke

Local non-destructive validation:

```bash
npm run dr:readiness
```

The smoke validates required DR docs, package scripts, env examples and public
GET-only readiness endpoints. It does not read local `.env` files, use secrets,
call write endpoints, print response bodies or restore data.

Use public-skip mode when offline:

```bash
DR_SMOKE_SKIP_PUBLIC=true npm run dr:readiness
```

## Evidence to Record

For each release or DR rehearsal, record:

- backup timestamp and artifact names;
- checksum and gzip status;
- restore target type and isolation proof;
- migration/table/workflow/credential counts as counts only;
- RPO and RTO measured or accepted;
- components covered: database, MinIO, Qdrant, Ollama, Evolution, Coolify and
  observability/status service;
- commands executed and whether they were local, public-only or operator-shell;
- explicit blockers for missing volume/object restore evidence.

Full DR is not closed until database restore, persistent volume/object evidence,
Coolify state recovery evidence and observability owner/escalation evidence are
all current for the claimed release line.

## Evidence Freshness Policy

The release gates use `scripts/dr-evidence-policy.mjs` and fail closed when
evidence is stale or belongs to another release. Defaults are:

- `OPS_MAX_BACKUP_AGE_HOURS=26` for the newest verified backup set;
- `GO_LIVE_MAX_DR_REHEARSAL_AGE_DAYS=30` for an isolated restore drill.

A restore attestation must also provide positive measured or accepted targets
in `DR_RPO_MINUTES` and `DR_RTO_MINUTES`, plus
`DR_RESTORE_REHEARSAL_BUILD_SHA` and
`DR_RESTORE_REHEARSAL_MIGRATION_COUNT`. The build must match the expected API
build and the migration count must match `GO_LIVE_EXPECTED_MIGRATION_COUNT`
(the checked-out migration count is used when no explicit override is set).
These variables describe evidence already collected; setting them does not
perform or prove a restore.

Local retention is not offsite protection. The current automated PostgreSQL
job keeps artifacts on the application host. Offsite remains an explicit
blocker until an independent destination, encryption/access policy, retention,
copy verification and isolated restore have been selected and exercised.

### Prepared encrypted offsite path

The repository includes `ops/backup/dz23-backup-offsite-restic` and hardened
systemd units under `ops/systemd/`. The uploader accepts a reviewed Restic
repository, including an S3-compatible OCI Object Storage bucket, but fails
closed until the encrypted repository and root-only password file already
exist. It validates local checksums/gzip, requires `build_sha` and
`migration_count`, binds the artifacts required by backup format 4
(`dz23-postgres.dump.gz`, `evolution-postgres.dump.gz`,
`coolify-postgres.dump.gz`, `dz23-required-roles.sql`, `README.txt`), uploads
with release/schema tags and runs `restic check`. It never initializes,
expires or prunes remote snapshots automatically.

Production activation remains blocked until an independent repository and
credentials are provisioned. After activation, restore its snapshot into an
isolated target and compare checksum, build, migration count and database
invariants before changing the offsite gate to PASS.

If an upload returns a snapshot ID but the subsequent `restic check` fails,
leave the timer disabled and do not delete or overwrite the snapshot. Record
the snapshot ID and backup tag, run `restic snapshots --json --tag
backup-<timestamp>` and `restic check --read-data-subset=5%`, then restore that
specific snapshot into an isolated PostgreSQL instance. Only an operator may
accept the existing tag after matching the six manifest checksums, build SHA,
migration count and restore results. A retry intentionally fails closed on the
tag collision until that evidence is recorded.
