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

Uma cópia de segurança traz de volta o que foi apagado depois dela, a senha que alguém
trocou e a pessoa que saiu de uma empresa. Nenhum banco restaurado atende ninguém antes
de tudo isso ser refeito e conferido.

O registro que fica fora do servidor anota as três coisas, sempre só com o identificador
e a hora: nenhuma senha, nome ou contato. Um só arquivo, um só comando.

O próprio banco guarda em que ponto está, e só `reaplicar` muda isso:

| Estado | O que quer dizer | O que funciona |
| --- | --- | --- |
| `restaurado` | veio de uma cópia, ou quem opera avisou | `conferir` e `reaplicar` |
| `conferindo` | os apagamentos estão sendo refeitos | `conferir` e `reaplicar` |
| `liberado` | em uso; tudo o que se conhecia até a parada foi refeito | tudo |

O estado não fecha o sistema: quem o mantém fechado é este guia. Enquanto não for
`liberado`, a Administração Master mostra um alerta que não sai, a API repete
`database_recovery_open` no registro a cada 10 minutos, `production:check` recusa a
publicação, e `exportar` recusa em todas as formas.

**Toda restauração, inteira ou parcial, começa por `restaurado`.** Por quê: só a cópia
inteira, tirada depois da migração `20261229000710` e restaurada em outro banco, se
reconhece sozinha. A cópia de antes dela, a parcial e a imagem do disco devolvem o dado
apagado num banco que continuaria `liberado`, sem alerta e sem recusa.

Antes de uma parada planejada, inclusive para trocar o servidor do banco, promover uma
réplica, usar `pg_upgrade` ou restaurar só uma parte: feche o sistema (público e
rotinas), anote a hora, desligue o `dz23-registro-apagamentos.timer` e só depois rode
`dz23-registro-apagamentos --encerrar`, com o banco e o contêiner da API ainda no ar.
Isso prova que o registro vai até a hora anotada. Só então pare a API. O timer ligado depois
disso tira o encerramento.

Os comandos rodam na imagem da API, com o ambiente dela (banco, armazenamento, memória
da Sofia), a `DATABASE_MIGRATION_URL` e a mesma `PRIVACY_ERASURE_LOG_KEY` do sistema
que exportou (ela fica no cofre). A API fica parada: abra um contêiner só para isto,
como root no servidor, com a pasta do registro (passo 2) dentro dele em `/registro`.
`<api>` é o contêiner da API, que `docker ps -a` mostra mesmo parado.

```bash
umask 077
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' <api> > /root/api.env
docker run --rm -it --user 0 --env-file /root/api.env \
  --network "$(docker inspect --format '{{.HostConfig.NetworkMode}}' <api>)" \
  --mount type=bind,source=<pasta>,target=/registro \
  "$(docker inspect --format '{{.Config.Image}}' <api>)" sh
ls -l /registro
```

`<pasta>` é sempre o caminho completo, que começa com `/` (por exemplo
`/root/recuperacao`): com um nome simples e `-v`, o Docker monta uma pasta vazia sem
avisar; com `--mount`, ele recusa. O `ls`, já dentro do contêiner, tem de mostrar os dois
arquivos do passo 2, com o tamanho e a data que eles têm no servidor. Se não mostrar,
saia e corrija antes de seguir.

Se o banco foi restaurado em outro endereço ou nome, corrija antes, em `/root/api.env`,
todos os endereços de banco (`DATABASE_URL`, `DATABASE_MIGRATION_URL`,
`DATABASE_SCHEDULER_URL` e `DATABASE_OMNICHANNEL_WORKER_URL`): os comandos agem no
banco que está ali.
Isso vale só para este contêiner: a API de verdade é corrigida antes de subir (passo 4).
Os comandos `node` abaixo são dentro dele. No fim, saia com `exit` e apague
`/root/api.env`, que tem segredos. Sem o contêiner da API, use o ambiente guardado no
cofre e a imagem da versão publicada.

1. Deixe tudo parado: público, rotinas, API e o timer. `--parou-em` é a hora anotada
   antes de encerrar; se o servidor caiu, a hora da queda (ISO 8601, com o fuso).
   Confira essa hora por outro meio. O comando recusa a que é anterior a um apagamento
   que o registro ou o banco conhece, mas um apagamento que nenhum dos dois conhece ele
   não tem como descobrir: com a hora errada, esse dado volta sem aviso.
2. Traga a cópia mais nova, guardada fora do servidor, de `apagamentos.jsonl` e
   `apagamentos.jsonl.cabeca.json` (pasta `registro-de-apagamentos/<dia>/`), as duas
   para o mesmo lugar. O registro certo é o último antes da parada, não o do dia da
   cópia do banco.
3. Restaure. Se for o banco inteiro, aplique as migrações
   (`node dist/api/src/database/migration/runner.js`); prefira reconstruir o índice
   da Sofia a partir dos dados em vez de restaurar o antigo. Em seguida, sempre:

```bash
node dist/scripts/privacy-erasures.js restaurado
node dist/scripts/privacy-erasures.js conferir --arquivo /registro/apagamentos.jsonl
node dist/scripts/privacy-erasures.js reaplicar --arquivo /registro/apagamentos.jsonl --parou-em 2026-12-26T18:30:00-03:00
```

   `conferir` sai com `2` até o banco ser liberado: ele mostra o que voltou.

   `reaplicar` também suspende o acesso que a cópia trouxe, porque o banco não sabe o que
   foi removido depois dela. A resposta mostra quanto de cada um em `acessoSuspenso`, e a
   tabela "O acesso depois da cópia" diz como cada pessoa refaz o seu.
4. `reaplicar` saiu com `0`: o banco está liberado. Copie os dois arquivos de `<pasta>`
   para a pasta da rotina, por cima dos de lá: é o registro que liberou este banco, e só
   com ele a rotina continua, por mais que a recuperação tenha demorado.

```bash
install -m 0600 -o root -g root <pasta>/apagamentos.jsonl <pasta>/apagamentos.jsonl.cabeca.json /var/lib/dz23-registro-apagamentos/
```

   Se o banco mudou de endereço ou nome, corrija antes os mesmos quatro endereços na
   configuração da API de verdade e de todo serviço que usa o banco, e um quinto,
   `ROTATION_VERIFIER_DATABASE_URL`, no ambiente de quem confere a troca de segredos
   (`secret-rotation-provider-receipt` e os `rotation-verifier-*`): com o endereço velho,
   a conferência olha o banco errado. Recrie os
   contêineres: ligar de novo o antigo mantém o endereço velho. Confira com
   `docker inspect` que é o do banco restaurado.

   Só então suba a API e rode `dz23-registro-apagamentos` uma vez à mão, sem opção
   nenhuma; depois ligue as rotinas e o timer, e por último abra ao público.

   O código `1` diz que o registro falta, está estragado ou a execução falhou; o `2`, o
   que ainda falta. Resolva pela tabela e repita o comando: ele pode ser rodado de novo.

| O que `reaplicar` disse | O que fazer |
| --- | --- |
| o registro não foi encerrado na parada (o servidor caiu, por exemplo) | veja "Sem o encerramento" |
| o banco sabe mais que este registro | procure um mais novo. Se este é o último, ou se antes dele foi usado um mais antigo, veja em `soNoBanco` o que vai entrar (número, tipo e data) e repita com `--acrescentar "não existe registro mais novo"`: entra no registro e é conferido junto |
| a parada informada é anterior ao último apagamento conhecido | a hora está errada: descubra a certa. Se o apagamento é desta recuperação (um registro mais antigo foi usado antes), use a hora que a resposta mostra e junte `--janela-conferida "<seu nome>"`, depois de conferir que nada foi apagado por fora |
| o registro é de outro sistema, ou não diz de qual é | traga o arquivo certo |
| não há registro neste caminho | procure nas cópias de fora; se ele não existe, veja "Sem registro nenhum" |
| a cópia, ou o registro, é de antes de o sistema anotar as senhas, os vínculos, os papéis e os aplicativos | veja "Sem o encerramento": com o nome de quem conferiu, abre, e todas as senhas caem |
| `empresasSemAdministrador`: quem administrava saiu ou mudou de papel, e quem entrou no lugar não está na cópia | não impede a liberação. Antes de abrir ao público, a Administração Master chama de novo quem administra cada uma |
| processo aberto segura um dado (`pendentes`) | suba só a API, encerre o processo no cadastro do cliente, pare a API e repita |

**Só a API** quer dizer: sem acesso do público, sem rotinas e sem timer, usada por quem
está cuidando da recuperação. É o único caso em que ela sobe antes de `liberado`.
Antes, corrija o endereço do banco nela, como no passo 4: senão o que for refeito vai
para o banco antigo.

**O acesso depois da cópia.** Quem não mudou nada depois da cópia entra com a mesma senha,
Google ou aplicativo autenticador. O resto volta suspenso ou encerrado, e avise os
clientes disso antes de abrir ao público:

| O que a cópia trouxe | Como fica | Como volta |
| --- | --- | --- |
| senha trocada depois da cópia | nem a antiga nem a nova valem | a pessoa cria outra em "Esqueci a senha", pelo e-mail |
| pessoa que saiu de uma empresa depois da cópia | suspensa: não entra nela | quem administra a empresa decide: remover ou reativar |
| pessoa que mudou de papel ou de perfil de acesso depois da cópia | suspensa, com o menor papel (só leitura) | quem administra a empresa escolhe o papel e a reativa |
| perfil de acesso que a empresa mudou depois da cópia | sem permissão nenhuma: quem o usa não vê nada | quem administra a empresa marca as permissões de novo e grava |
| aplicativo autenticador desligado depois da cópia | continua desligado | a pessoa liga de novo em Segurança, se quiser |
| aplicativo autenticador trocado depois da cópia | continua pedindo o código, e nenhum dos dois aplicativos vale | a pessoa pede a liberação na tela de entrada |
| aplicativo autenticador ligado pela primeira vez depois da cópia | a senha da cópia não vale | a pessoa cria outra pelo e-mail e liga o aplicativo de novo |
| o mesmo, para dono, administrador e Administração Master | nem a senha nem o Google entram | a pessoa abre o link de "Esqueci a senha", que prova o e-mail, e ativa a proteção antes de usar o sistema |
| chave de acesso | suspensa | a pessoa entra com a senha (e o código do aplicativo, se usa) e a reativa em Segurança, com o aparelho |
| sessão aberta | encerrada | entrar de novo |
| códigos de recuperação | deixam de valer | gerar outros em Segurança |
| chave de API, também a das conexões de IA | desligada | o dono liga, uma a uma, as que reconhece |
| convite e link de redefinir senha | cancelados | enviar outro |
| pedido de recuperação do segundo fator ainda aberto | cancelado | a pessoa pede de novo na tela de entrada |
| link de documento e de orçamento | cancelados | enviar outro |
| avisos no navegador | desligados | ligar de novo |

Quem recebe e-mail na caixa da conta sempre volta a entrar. Sem senha, a pessoa cria uma pelo
link "Esqueci a senha". Sem o aplicativo autenticador, inclusive quem trocou de aparelho
depois da cópia, pede a liberação na tela de entrada, e a Administração Master confere quem é.

**Dono único que perdeu a caixa de e-mail.** Se a senha dele caiu e o Google foi recusado, só o
link enviado à caixa devolve o acesso, e hoje o sistema não tem caminho seguro para trocar o
e-mail da conta: não há tela nem comando. O que fazer:

1. Confira por telefone ou vídeo se a pessoa é mesmo o dono.
2. Peça a ela que recupere a caixa com quem a fornece. Se o endereço é do domínio da empresa,
   quem administra o domínio pode criar a mesma caixa de novo.
3. Com a caixa de volta, a pessoa usa "Esqueci a senha".

Se a caixa não tem volta, a pessoa fica sem entrar. Registre o caso e avise a dona do projeto:
falta uma função no sistema. Não troque o e-mail direto no banco, não marque o e-mail como
provado e não use `--manter` para contornar. Os dados da empresa continuam guardados.

Ninguém libera a si mesmo. Se quem trocou o aplicativo é a única pessoa da Administração
Master, quem opera o servidor confere com ela, por telefone ou vídeo, e roda
`npm run platform:owner:access-review -- --encerrar <id da conta> --operador "<nome>"`
(sem argumentos, o comando lista as contas). Isso encerra tudo o que a cópia trouxe dela,
a senha também: ela cria outra pelo e-mail e ativa a proteção de novo.

Dono, administrador e Administração Master que ligaram o aplicativo depois da cópia aparecem
nesse mesmo comando com `aguardaProvaDoEmail`. Fale com cada um antes de abrir ao público e
registre a decisão. Nem `--manter` nem `--encerrar` dispensam o link do e-mail; quando a
pessoa o usa, a conta sai sozinha dos pendentes.

A prova do e-mail antes do Google vale só para estes três papéis: dono, administrador e
Administração Master. As outras pessoas, mesmo com perfil de dinheiro ou contratos, voltam
pelo Google sem ela, com o prazo normal para ativar a proteção.

**Todas as senhas caem**, e não só as trocadas, quando o registro não prova o que mudou:
não há registro, ele para mais de uma hora antes da parada, ou a cópia é de antes de o
sistema anotar (migração `20261229000960`). A resposta mostra quantas e por quê em
`todasAsSenhas`. Ninguém digita nada a mais: cada pessoa cria a sua pelo e-mail. Nesse caso
todo dono, administrador e Administração Master sem aplicativo na cópia também prova o e-mail
antes de entrar pelo Google (`provasDeEmailPedidas` diz quantos), e
o papel, o perfil e o aplicativo mudados depois do registro não têm como ser achados: confira
por outro meio, como em "Sem o encerramento".

A resposta diz em `acessosEncerrados` quantos voltaram com a cópia e foram encerrados, por
tipo: `senha`, `vinculo_fim`, `papel`, `perfil`, `aplicativo_fim` (desligado) e
`aplicativo_volta` (trocado ou ligado).

**Conferência antes de abrir ao público:**

1. Rode `conferir` com o mesmo registro. Com código `0`, nada do que ele conhece voltou:
   nem dado apagado, nem senha antiga, nem quem saiu, nem papel, perfil ou aplicativo de antes.
2. Com só a API no ar, peça um link em "Esqueci a senha" para um e-mail seu e veja se ele
   chega: sem o envio de e-mail, quem teve a senha encerrada não entra.
3. Resolva cada empresa de `empresasSemAdministrador`.
4. Duas coisas o registro não anota e voltam como estavam na cópia. Confira pelos e-mails e
   atendimentos feitos desde ela: o certificado trocado e a integração desligada.

**Sem o encerramento.** Rode o `reaplicar` do passo 3: ele refaz o que o registro tem e
para em `conferindo`. Confira por outro meio (e-mails, atendimentos) o que mudou depois da
última exportação: pedidos de apagamento, senhas trocadas, pessoas que saíram de uma
empresa ou mudaram de papel, perfis de acesso mudados e aplicativos trocados. Se houver algum, suba só a API, refaça cada um e pare a API (para a senha, a
pessoa pede um link em "Esqueci a senha").
Repita com `--janela-conferida "<nome de quem conferiu>"`. Se a última exportação for de
mais de uma hora antes da parada, o comando pede também
`--ultima-exportacao "<hora do registro>"`: procure antes um registro mais novo. A hora
que vale é a do banco; quem decide é o número do último apagamento, não a data.

**Banco em uso que ficou `restaurado`** sem ter voltado de cópia (réplica promovida,
`pg_upgrade`, troca de servidor, ou `restaurado` digitado por engano): nada voltou, e um
comando resolve, com o último registro exportado e a hora de agora. Rode primeiro sem
`--acrescentar`: se o banco souber mais, ele mostra o que vai entrar; aí repita com ele.
Se o comando pedir, junte `--ultima-exportacao "<hora do registro>"`. Depois, passo 4.
`--banco-em-uso` mantém o acesso de todos como está. Ele vale só aqui: se o banco, ou
parte dele, voltou de uma cópia, não o use.

```bash
node dist/scripts/privacy-erasures.js reaplicar --arquivo /registro/apagamentos.jsonl --parou-em <hora de agora> --janela-conferida "<seu nome>" --acrescentar "não existe registro mais novo" --banco-em-uso "este banco está em uso e nenhuma cópia restaurada nele ficou sem refazer"
```

**Sem registro nenhum.** O mesmo comando, sem `--banco-em-uso` e com `--ultima-exportacao "nunca"`, começa um
registro com o que o banco sabe. Num banco que voltou de cópia, faça antes a conferência
de "Sem o encerramento", desde a data da cópia: o que foi apagado, e quem saiu de uma
empresa depois dela, só existe nesses pedidos. As senhas caem todas, sem conferência.

Cópia que não conhece nenhum apagamento (tirada antes do primeiro): de dentro dela não
dá para saber que faltou algo, e `conferir` com um registro daquele dia não mostra nada
guardado. Só o registro da parada libera.

Banco em uso cuja rotina ficou parada mais de uma hora: `exportar` e `--encerrar`
recusam, porque o arquivo pode ser uma cópia antiga. Procure o mais novo. Se for esse
mesmo, rode `dz23-registro-apagamentos --retomar "este banco está em uso e nenhuma cópia
restaurada nele ficou sem refazer"`; para encerrar, rode `--encerrar` depois.

O registro é assinado com `PRIVACY_ERASURE_LOG_KEY`, que só existe no ambiente da
API e no cofre. Linha a menos, número, data ou encerramento mudados à mão são
recusados mesmo com a cabeça refeita. Limite: quem é root no servidor em uso tem o
arquivo e a chave; contra ele valem as cópias de fora, uma pasta por dia. Para
trocar a chave, guarde o arquivo atual e comece outro com
`--primeira-vez "este banco está em uso e nenhuma cópia restaurada nele ficou sem refazer"`,
nunca sobre uma cópia que ainda não foi refeita. Ao ligar a chave pela
primeira vez, faça o mesmo: registro sem assinatura não é aceito com ela.

O registro é dado pessoal pseudonimizado: identificadores, sem nome, contato ou senha.
Só o root no servidor (pasta 0700, arquivos 0600) e quem cuida das cópias podem
lê-lo, só para refazer o que mudou depois de uma cópia, enquanto existir uma cópia que possa trazer o
dado de volta.

Instalação: `ops/backup/dz23-registro-apagamentos` vai para `/usr/local/sbin/`, as
unidades de `ops/systemd/` para `/etc/systemd/system/`. No arquivo de ambiente da
unidade, defina `R2_UPLOADER` (o programa que envia a cópia para fora) e
`DZ23_API_CONTAINER_FILTER` (como achar o contêiner da API, no formato de
`docker ps --filter`). Rode uma vez à mão com `--primeira-vez` e a frase
acima, e depois ligue o timer. Uma rodada que falhou aparece em `systemctl --failed`.

**Na publicação da migração `20261229000710`:** logo depois de aplicá-la, tire uma cópia
inteira nova e confira que ela restaura. As anteriores não se reconhecem sozinhas:
separe-as com o aviso "começa por `restaurado`" e aposente cada uma no prazo de guarda
das cópias. Até a última vencer, não use uma delas se houver mais nova.

**Na publicação da migração `20261229000910`:** faça o mesmo. Uma cópia de antes dela
continua servindo, mas com ela todas as senhas caem.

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
