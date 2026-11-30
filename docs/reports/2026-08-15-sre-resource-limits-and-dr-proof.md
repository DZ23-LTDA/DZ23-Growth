# DZ23 — limites de recursos e prova DR atual

> Documento histórico; o produto atual não inclui n8n (ver `PLANO-MESTRE.md`).

Data UTC: 2026-08-15

Build em produção: `eb155cf83d287fcaa7ad9b19e385022930af205b`

## Limites graduais aplicados pelo Coolify

Baseline do host ARM64 antes da alteração: 2 vCPU, 11 GiB de RAM, 7,6 GiB disponíveis, sem swap e disco em 38%. Frontend e API estavam saudáveis, sem restart/OOM, mas todos os limites Docker estavam zerados.

Valores persistidos na fonte de verdade do Coolify e materializados após rolling redeploy:

| Aplicação | CPU | Memória máxima | Reserva | Swap máximo | Swappiness |
|---|---:|---:|---:|---:|---:|
| Frontend | 0,5 | 256 MiB | 32 MiB | 256 MiB | 0 |
| API | 1,5 | 3 GiB | 512 MiB | 3 GiB | 0 |

Após o rollout, `docker inspect` confirmou os limites nos dois containers. Ambos permaneceram `healthy`, com zero restart e `OOMKilled=false`. Smoke público passou 25/25, smoke público seguro 8/8 e `/api/version` confirmou o build acima. PIDs permanecem sem limite: a versão atual do Coolify não possui campo nativo para `pids_limit`; não foi injetada opção de runtime sem homologação.

Esses valores são a primeira faixa conservadora, não sizing definitivo. CPU/memória/PIDs dos serviços de dados e IA dependem de medição de pico por 24–72 horas, especialmente com Ollama carregado, voz e processamento de documentos simultâneos.

## Backup posterior ao release

O oneshot oficial `dz23-postgres-backup.service` foi executado somente depois de confirmar estado `inactive`. Resultado: `success`, `ExecMainStatus=0`.

Conjunto imutável preservado: `20260815T082123Z`.

- DZ23: `7.478.911` bytes;
- roles e metadados presentes;
- `sha256sum -c`: todos os arquivos aprovados;
- `gzip -t`: DZ23 aprovado;
- archives legíveis pelo PostgreSQL 18;
- leitura data-only de `schema_migrations`: exatamente 172 registros.

O conjunto anterior foi preservado. Nenhum backup foi apagado ou substituído.

O script automático foi versionado em `ops/backup/dz23-postgres-backup`, testado por contrato e `bash -n`, e instalado atomicamente em `/usr/local/sbin/dz23-postgres-backup`. A versão anterior foi preservada como `dz23-postgres-backup.pre-db7a4a09-20260815T082722Z`. Uma nova execução real gerou `20260815T082733Z`, com `Result=success`, checksums aprovados e metadados sanitizados `build_sha=eb155cf83d287fcaa7ad9b19e385022930af205b` e `migration_count=172`. Assim, os próximos backups automáticos passam a vincular a evidência à release e ao schema sem gravar credenciais.

## Restore drill isolado

O restore foi realizado em `postgres:18-alpine`, ARM64, sem rede, sem porta publicada, com filesystem em `tmpfs`, backup montado somente leitura e credencial aleatória temporária. O container foi removido por `trap` ao final.

Resultado DZ23:

- restore: aprovado;
- duração observada: 6.769 ms;
- migrations: 172;
- tabela `public.users`: presente;
- constraints não validadas: zero.

Resultado n8n:

- restore: aprovado;
- duração observada: 3.937 ms;
- tabelas `public.workflow_entity` e `public.migrations`: presentes.

Uma primeira tentativa usou o mount antigo `/var/lib/postgresql/data`, incompatível com a imagem PostgreSQL 18; o container encerrou antes do restore e foi removido. Uma repetição conjunta restaurou ambos os dumps, mas a asserção auxiliar de contagem baseada em `pg_class` estava incorreta e fez o harness sair com código 1 depois dos restores. As validações finais usam registros/tabelas concretos e passaram. Containers temporários restantes: zero.

RTO técnico observado para estes dumps pequenos: 6,8 segundos para DZ23 e 3,9 segundos para n8n. O RPO no momento da prova corresponde ao backup de `20260815T082123Z`; metas comerciais ainda precisam de aprovação do proprietário.

## Bloqueio DR restante

Não há destino independente configurado: sem S3/OCI Object Storage, NFS/CIFS, segundo disco, restic/rclone/borg ou storage remoto no Coolify. Os backups continuam no mesmo `sda` da produção. Portanto, o restore local atual está comprovado, mas DR contra perda total do host continua incompleto.

O próximo passo é cadastrar um destino offsite independente, copiar o conjunto cifrado, verificar checksum no destino e executar restore a partir da cópia remota. Nenhuma alegação offsite é feita antes dessa prova.
