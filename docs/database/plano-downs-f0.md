# Plano F3-DOWNS — `down/` para as migrações da F0 que não têm par

- **Situação:** EXECUTADO na F3-DOWNS (base `9c4db127`). Resultado na §5; o plano original (§1–§4) fica como
  registro. Evidências: `D:\IA-Workspace\DZ23\evidencias\F03\DOWNS\`.
- **Situação anterior:** plano (09/12/2026, F3-PRE). Nada foi alterado em migração.
- **Base:** HEAD `89ae438c`. Pasta: `backend/api/src/database/migration/scripts/` (80 migrações `.sql`) e
  `scripts/down/` (61 arquivos).
- **Norma:** GOAL V3.2 §5 item 12 ("toda migration `up` exige seu arquivo `down/` correspondente", ciclo
  `up -> down -> up` em PostgreSQL real, sem remoção silenciosa de dados); GOAL §20 ("migrations em banco vazio e
  upgrade de versão anterior suportada (ciclo up -> down -> up)"); GOAL §33 ("plano para dar down/ às 19 migrações da F0").

## 1. Inventário (conferido por script: para cada `scripts/*.sql`, existe `scripts/down/<mesmo nome>`?)

Resultado: **19 sem `down/`**, todas da F0 (prefixo `20261128`). Nenhum `down/` órfão. Todas as migrações da F1, F2 e
F3 (de `20261201100000` a `20261203001750`) têm par.

| # | Migração | Linhas | O que faz (cabeçalho) | Tem comando destrutivo? | Proposta de `down/` |
|---|---|---|---|---|---|
| 1 | `20261128100000_baseline_dz23_v1.sql` | 6893 | linha de base do banco v1: papéis, esquemas `dz23_api`/`dz23_private`, todas as tabelas iniciais | 1 ocorrência | **Irreversível por desenho** (ver §2) |
| 2 | `20261128110000_rls_e_auditoria_completos.sql` | 636 | F0-C4: RLS por inquilino em toda tabela com `tenant_id`, auditoria só-inserção, `search_path` fixo | 1 ocorrência | **Irreversível por desenho** (ver §2) |
| 3 | `20261128130000_omnichannel_worker_role.sql` | 244 | F0-D8: papel `dz23_omnichannel_worker` e acesso à fila | não | `down` com recusa se a fila tiver item em andamento; revoga grants e funções; o papel não é apagado (papéis ficam fora de migração de rollback) |
| 4 | `20261128140000_omnichannel_outbound_dispatch.sql` | 505 | F0-D8b: worker cuida de `outbound_send` | não | recusa se houver envio pendente/reservado; recria as funções da 130000 |
| 5 | `20261128160000_omnichannel_dispatch_at_most_once.sql` | 594 | F0-D8c: envio ao WhatsApp no máximo uma vez | não | recusa com envio iniciado (`dispatch_token` gravado); volta as funções da 140000 |
| 6 | `20261128170000_storage_quota_reservations.sql` | 67 | F0-D6c: cota de armazenamento por reserva | não | recusa se houver reserva aberta; remove tabela/função de reserva |
| 7 | `20261128180000_billing_subscription_event_order.sql` | 31 | F0-D6d: `subscriptions.last_stripe_event_at` | não | `DROP COLUMN` só se todos nulos; senão recusa (dado de ordenação de evento) |
| 8 | `20261128190000_inbox_message_resend_link.sql` | 40 | F0-D8d: reenvio manual no máximo uma vez | não | recusa se houver vínculo de reenvio; remove coluna/índice |
| 9 | `20261128200000_billing_snapshot_failure_reconciliation.sql` | 93 | F0-D6e: alerta quando a Stripe desiste do reenvio | não | recusa se houver alerta aberto; remove objetos |
| 10 | `20261128210000_omnichannel_lease_exhausted_sent.sql` | 197 | F0-D8e: lease esgotado com id do provedor conclui como enviado | não | volta as funções da 160000 (sem dado novo) |
| 11 | `20261128220000_billing_webhook_claim_subscription_tombstone.sql` | 85 | F0-D6f: reserva atômica do evento Stripe (`claimed_at`) | não | recusa se houver reserva ativa; remove coluna |
| 12 | `20261128230000_omnichannel_settle_exhausted_while_paused.sql` | 169 | F0-D8f: liquidação de leases esgotados com o worker pausado | não | volta as funções da 210000 |
| 13 | `20261128240000_billing_webhook_claim_token_restrictive_marker.sql` | 80 | F0-D6g: `claim_token` por reserva | não | recusa se houver reserva ativa; remove coluna e política |
| 14 | `20261128250000_c4b_reforcos_rls.sql` | 323 | F0-C4b: reforços de RLS | não | **reverter só se for para reaplicar logo**: o `down` reabre política mais fraca. Proposta: `down` que recusa sempre fora de banco descartável (exige `dz23.allow_weaker_rls_down = 'on'` na transação) e, com a chave, recria as políticas da C4 |
| 15 | `20261128270000_b7_limpeza_final.sql` | 81 | F0-B7: limpeza final (canal `mobile_app` etc.) | não | recria só o que foi removido de esquema, sem dado |
| 16 | `20261128280000_e1_remove_tabelas_app_celular.sql` | 71 | F0-E1 (DEC-54): remove tabelas do app de celular | 3 ocorrências | recria as tabelas **vazias** com o esquema anterior (o dado não volta; o cabeçalho do `down` avisa). Conferir que a `up` recusava apagar com dado (`"Não apaga dado em silêncio"`) |
| 17 | `20261128290000_f0g_plataforma_e_catalogo.sql` | 84 | F0-G: `list_platform_tenant_inventory` e catálogo | não | recria as funções anteriores |
| 18 | `20261128300000_f0g2_catalogo_somente_leitura.sql` | 61 | F0-G2: catálogo só leitura (conferência ampliada) | não | volta a verificação da 290000 |
| 19 | `20261128310000_f0g3_catalogo_privilegio_coluna.sql` | 70 | F0-G3: privilégio por coluna no catálogo | não | volta a verificação da 300000 |

"Comando destrutivo" = contagem de `DROP TABLE`, `DROP COLUMN` ou `DELETE FROM` no arquivo `up`. A coluna "Proposta"
é hipótese de trabalho: cada `down` só é escrito depois de ler a `up` inteira.

## 2. Por que a linha de base e a C4 ficam sem `down` reversível

- `backend/tests/baseline-schema.test.ts:174-181` fixa: a pasta começa pela linha de base e pela C4, e "não há rollback
  de migrações antigas" (o teste confere `migration/down/`, que não existe, não `scripts/down/`). Foi uma decisão da F0.
- Desfazer a linha de base = apagar o banco inteiro. Desfazer a C4 = tirar RLS de todas as tabelas, o que seria um
  rebaixamento de segurança.
- Proposta: `down/20261128100000_baseline_dz23_v1.sql` e `down/20261128110000_rls_e_auditoria_completos.sql` existem
  mas **só recusam**, com `RAISE EXCEPTION 'DZ23_F0_BASELINE_IRREVERSIBLE'` e o motivo, e o cabeçalho explica o caminho
  real de rollback: restaurar backup (docs/disaster-recovery-runbook.md) ou recriar o banco descartável. Isso cumpre "toda
  `up` tem `down`" sem fingir reversibilidade. **Exige decisão da dona** (PEND-11), porque muda a regra fixada pelo teste
  da F0.

## 3. Lacunas de processo encontradas

| ID | Severidade | Lacuna | Prova |
|---|---|---|---|
| DW-01 | MÉDIO | Nenhum teste exige que **toda** migração nova tenha `down/`; hoje depende de cada teste estático citar o seu `down` | busca por teste que percorra `scripts/` e confira `down/`: só os testes individuais (ex.: `backend/tests/f2-fix13-migration.test.ts:22`) |
| DW-02 | MÉDIO | Não há ciclo `up → down → up` automatizado para o conjunto. Só alguns `down` rodam de verdade no Postgres (ex.: `backend/tests/f2-fix9-downs.integration.test.ts`, FIX4 `evidencias/F03/FIX4/04-down-001750.txt`) | `ci.yml` (lista de integrações, `.github/workflows/ci.yml:216`) |
| DW-03 | BAIXO | O motor não aplica `down`: o `down` é rodado à mão e a linha de `schema_migrations` é apagada à mão (cabeçalho de `scripts/down/20261201100000_company_branch.sql:1-4`). Não há comando `db:migration:down` | `backend/api/src/database/migration/migration.engine.ts:71` (só `schema_migrations` de ida); `backend/package.json:19-21` |

## 4. Tarefa F3-DOWNS

**DoR:** ID F3-DOWNS · fase F3 · pode rodar em paralelo à F3-AE (arquivos diferentes; registrar lock em
`evidencias/LOCKS.json` porque há dois agentes) · branch da fase · owner: 1 subagente Claude Opus (migração) · banco
descartável `dz23_f3_downs` · decisão PEND-11 necessária só para os itens 1 e 2.

**Passos:**

1. Escrever os 17 `down/` reversíveis (itens 3–19), no padrão dos `down` da F1–F3: `SET LOCAL lock_timeout`, papel
   `dz23_migrator`, `search_path` vazio, **recusa antes de qualquer `DROP` se houver dado** (padrão
   `DZ23_*_DOWN_NOT_EMPTY` da FIX4 e da FIX5), cabeçalho com o que se perde e como exportar.
2. Itens 1 e 2: `down` que só recusa (após PEND-11).
3. Teste estático novo `backend/tests/migration-downs-coverage.test.ts`: para todo `scripts/*.sql` existe
   `scripts/down/<nome>`; todo `down` tem `lock_timeout`, recusa de papel e não tem `BEGIN/COMMIT`.
4. Teste de integração novo `backend/tests/migration-cycle.integration.test.ts` no banco descartável: aplica tudo,
   roda os `down` em ordem inversa até a C4 (cada um numa transação), confere que o esquema volta ao estado anterior
   (comparação por catálogo: tabelas, colunas, funções, políticas, grants), e reaplica as `up` (`up → down → up`).
   Os `down` que recusam com dado são testados também com dado (recusa sem efeito).
5. Opcional (DW-03): `db:migration:down -- --to <arquivo>` que roda os `down` e apaga a linha de `schema_migrations`
   numa transação, só com `DZ23_ALLOW_MIGRATION_DOWN=1` e nunca em URL que não seja local/descartável.
6. Junções (coordenador): `ci.yml` (+ `tests/migration-cycle.integration.test.ts`), sem mudar `FORWARD_MIGRATIONS`
   (não há migração nova).

**Aceite:** 19/19 com `down/`; teste de cobertura verde; ciclo `up → down → up` verde no Postgres para as migrações
reversíveis; recusas provadas; nenhum `down` apaga dado sem recusa; auditoria sem CRÍTICO/ALTO.

## 5. Resultado da F3-DOWNS (base `9c4db127`)

### 5.1 Os 19 `down/` da F0

Todos seguem o molde dos `down` da F1–F3 (`SET LOCAL lock_timeout = '5s'`, recusa de papel que não seja o
`dz23_migrator`, `search_path` vazio, sem `BEGIN/COMMIT`, `SET LOCAL search_path TO DEFAULT` no fim) e são rodados à
mão numa transação, apagando depois a linha de `schema_migrations`. Corpos de função, políticas e tabelas de volta
foram **copiados do texto** da migração anterior (linha de base, C4, 130000, 140000 e 160000) por um gerador, nada
redigitado; o ciclo da §5.3 confere que o catálogo volta igual.

| # | Migração | O que o `down` faz | Recusa quando (`DZ23_F0_DOWN_HAS_ROWS:<motivo>`) |
|---|---|---|---|
| 1 | `100000_baseline_dz23_v1` | **só recusa** `DZ23_F0_DOWN_IRREVERSIBLE` | sempre (ver §5.2, D1) |
| 2 | `110000_rls_e_auditoria_completos` | **só recusa** `DZ23_F0_DOWN_IRREVERSIBLE` | sempre (ver §5.2, D1) |
| 3 | `130000_omnichannel_worker_role` | tira claim(2)/complete/backlog e a política do migrador na fila; o papel fica (D5) | item `inbound_received` em `processing` |
| 4 | `140000_omnichannel_outbound_dispatch` | volta claim(2)/complete/backlog da 130000; tira as funções de envio e as 3 colunas | linha com `provider_message_id`/`dispatch_token`/`dispatch_started_at`; `outbound_send` em `processing` |
| 5 | `160000_omnichannel_dispatch_at_most_once` | volta as 6 funções da 140000; tira release/mark_uncertain/settle_message; CHECK de `delivery_status` da base | mensagem `uncertain`; envio iniciado sem id do provedor em `pending`/`processing` |
| 6 | `170000_storage_quota_reservations` | `DROP TABLE storage_quota_reservations` | qualquer reserva |
| 7 | `180000_billing_subscription_event_order` | tira `subscriptions.last_stripe_event_at`; devolve o `DELETE` do app nas reservas | `last_stripe_event_at` gravado |
| 8 | `190000_inbox_message_resend_link` | tira `resend_of_message_id`, CHECK, FK e índice | mensagem com vínculo de reenvio |
| 9 | `200000_billing_snapshot_failure_reconciliation` | tira a função de leitura | — (só função) |
| 10 | `210000_omnichannel_lease_exhausted_sent` | volta claim(3) da 160000 (`CREATE OR REPLACE`) | — (só corpo) |
| 11 | `220000_billing_webhook_claim_subscription_tombstone` | `DROP TABLE billing_subscription_tombstones`; tira `webhook_events.claimed_at` | `claimed_at` gravado; qualquer marcador |
| 12 | `230000_omnichannel_settle_exhausted_while_paused` | tira a função de liquidação | — (só função) |
| 13 | `240000_billing_webhook_claim_token_restrictive_marker` | tira `claim_token`, a política e o `UPDATE` por coluna; CHECK antigo do marcador | `claim_token` gravado; marcador fora de canceled/incomplete_expired |
| 14 | `250000_c4b_reforcos_rls` | volta políticas, funções e privilégios da C4; tira gatilhos e funções da C4b | **sem a chave** `dz23.allow_weaker_security_down` (D2) |
| 15 | `270000_b7_limpeza_final` | CHECK de provedor com `mobile_app`; limpeza de fixture executável pelo app | **sem a chave** (D2) |
| 16 | `280000_e1_remove_tabelas_app_celular` | recria **vazias** as duas tabelas, como na base (D6) | — (a up só apagava tabela vazia) |
| 17 | `290000_f0g_plataforma_e_catalogo` | inventário sem guarda de escopo; catálogo gravável pelo app | **sem a chave** (D2) |
| 18 | `300000_f0g2_catalogo_somente_leitura` | **sem efeito** (D4) | — |
| 19 | `310000_f0g3_catalogo_privilegio_coluna` | **sem efeito** (D4) | — |

### 5.2 Decisões (autonomia; cada uma com o risco aceito)

- **D1 — linha de base e C4 irreversíveis (era a PEND-11).** O `down` existe e só recusa com
  `DZ23_F0_DOWN_IRREVERSIBLE:<arquivo>`, explicando que o caminho é restaurar backup
  (`docs/disaster-recovery-runbook.md`) ou recriar o banco. Desfazer a base é apagar o banco; desfazer a C4 é tirar
  o RLS de tudo. O teste estático exige que esses dois `down` não tenham DDL nenhum. Risco aceito: a regra "toda up
  tem down reversível" fica com duas exceções declaradas; a proprietária pode ratificar ou pedir outro desenho.
- **D2 — chave para os `down` que reabrem brecha.** C4b, B7 e F0-G voltam proteções mais fracas (políticas FOR ALL,
  funções de plataforma sem escopo, limpeza executável pelo app, catálogo gravável). Só rodam com
  `SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true);` na mesma transação; sem a chave
  recusam antes de qualquer mudança (`DZ23_F0_DOWN_WEAKENS_SECURITY`). Risco: quem tiver a chave reabre a brecha —
  por isso ela é explícita e por transação.
- **D3 — conferência de dado que não se engana com RLS.** Todas as tabelas conferidas têm FORCE RLS, e
  `inbox_messages` não tem política que mostre linha ao migrador: um `EXISTS` simples daria "vazio" com linha
  presente (o erro da F0-E1b). Os `down` usam o padrão da E1b: `LOCK ... ACCESS EXCLUSIVE`, `NO FORCE`,
  `row_security off`, conferência, e o `FORCE` de volta. Provado: o teste com dado grava a linha com FORCE ligado e
  sem política, e a mutação que tira o `NO FORCE` faz o teste falhar (`05-mutacao-down-quebrado-falha.txt`).
- **D4 — 300000 e 310000 sem efeito.** As ups só repetiram REVOKE idempotentes e conferências; não criaram objeto.
  Devolver escrita por coluna seria inventar privilégio. Quem quiser o catálogo gravável usa o `down` da 290000.
- **D5 — o papel `dz23_omnichannel_worker` não sai.** Papel é do cluster (vale para outros bancos); sem as funções
  ele fica sem privilégio nenhum.
- **D6 — tabelas do app de celular voltam vazias.** A up recusava apagar com linha, então não havia dado a perder;
  o `down` recria esquema, RLS, políticas, gatilho e privilégios da base (com `REVOKE ALL` antes do `GRANT`, porque
  os privilégios padrão do migrador dariam `DELETE` a mais em `apple_auth_identities`).
- **D7 — o retrato compara o corpo das funções sem comentário de linha e com espaço normalizado.** Os `down` da
  F2-FIX13, FIX16 e FIX17 restauram corpos que diferem só em comentário (conferido por diff); comentário não muda
  comportamento. Risco: diferença dentro de literal com `--` passaria — improvável e coberto pelos testes de cada fix.
- **D8 — `pg_trgm` e `unaccent` ficam depois do `down` da F1-G1.** É a decisão escrita no próprio `down` (podem ter
  outros usos); a up usa `CREATE EXTENSION IF NOT EXISTS`, então a subida seguinte não muda nada. O ciclo aceita só
  essas duas sobras, só abaixo da 20261201140000 (`KNOWN_LEFTOVERS`).

### 5.3 Testes e números

- `backend/tests/migration-downs-coverage.test.ts` (unidade, roda no `test:rapido`): toda `scripts/*.sql` tem
  `scripts/down/<mesmo nome>`, nenhum `down` órfão, molde de cada `down`, `down` com `DROP TABLE/COLUMN`, `DELETE` ou
  `TRUNCATE` tem recusa de dado (fora a dívida DW-04, lista que só diminui), base/C4 só recusam, e os três da D2
  exigem a chave antes de qualquer DDL. TDD: vermelho com as 19 faltando (`01-RED-cobertura.txt`), verde 85/85
  (`03-GREEN-cobertura.txt`).
- `backend/tests/migration-cycle.integration.test.ts` (banco vazio dedicado, `MIGRATION_CYCLE_DATABASE_URL`; recusa
  banco que já tem `schema_migrations`): 80 up uma a uma como o motor, com retrato do catálogo depois de cada uma
  (esquemas, tabelas/visões/sequências com dono, RLS e ACL; colunas com tipo, nulo, padrão e ACL; restrições,
  índices, gatilhos, políticas, funções com dono/definer/config/ACL/corpo, tipos, extensões, privilégios padrão,
  comentários e a contagem de linhas de cada tabela); base e C4 recusam sem mudar nada; **78 down** em ordem reversa
  até a C4, cada um volta o catálogo **exatamente** ao retrato de antes da sua up; reaplicação pelo `MigrationEngine`
  do projeto (78 aplicadas, 0 pendentes) com catálogo final igual ao da primeira subida; 12 recusas com dado e 3 sem
  a chave. Resultado: **20/20 verde em ~16 s** no `dz23_f3_downs` (`04a-GREEN-ciclo-80-migracoes.txt`). Depois que a
  F3-AE entregou a `20261203001770` com o seu `down/`, de novo **20/20 verde** com 81 migrações e 79 `down`
  (`04c-ciclo-81-migracoes-com-001770.txt`; cobertura 87/87 em `03b-GREEN-cobertura-81.txt`). Última rodada: 82 migrações (com a
  `20261203001795` da F3-FIX7a), 20/20 verde (`04d-ciclo-82-migracoes.txt`).
- O ciclo achou e mostrou, antes da D7/D8, só diferenças de comentário em 3 `down` da F2 e as duas extensões da F1-G1;
  nenhum `down` da F1–F3 deixou estrutura para trás.

### 5.4 Lacunas da §3 depois da F3-DOWNS

| ID | Estado | Nota |
|---|---|---|
| DW-01 | **fechada** | `migration-downs-coverage.test.ts` exige `down/` de toda migração (inclusive as futuras: a 001770 da F3-AE só passa com o seu `down/`). |
| DW-02 | **fechada no código; falta a junção no CI** | ciclo automatizado no Postgres; o `ci.yml` é arquivo de junção (texto exato na §5.5). Até a junção, `integration-database-gate.test.ts` acusa a suíte nova fora do job do Postgres. |
| DW-03 | aberta (BAIXO) | continua sem `db:migration:down`; o ciclo do teste faz o papel no banco descartável. |
| DW-04 | **nova, MÉDIO** | 18 `down` da F1–F3 (a `20261203001500` saiu na F3-FIX8) apagam tabela/coluna com dado **sem recusar** (só avisam no cabeçalho "ATENÇÃO: apaga ..."): `20261201100000`, `20261201140000`, `20261202000300`, `20261202000900`, `20261202001000`, `20261202001500`, `20261202001700`, `20261202001900`, `20261203000200`, `20261203000300`, `20261203000400`, `20261203000450`, `20261203000600`, `20261203000900`, `20261203001000`, `20261203001050`, `20261203001100`, `20261203001400`. Fora do escopo/lock da F3-DOWNS; a lista no teste só diminui. |

### 5.5 Junção do `.github/workflows/ci.yml` (job `postgres-integration`; o coordenador aplica)

1. No passo "Bootstrap separated PostgreSQL roles", logo depois do primeiro `SQL` e **antes** do `chmod 600`:

```bash
          psql -h localhost -U dz23_test -d dz23_test -v ON_ERROR_STOP=1 -c "CREATE DATABASE dz23_migration_cycle TEMPLATE template0 ENCODING 'UTF8';"
          psql -h localhost -U dz23_test -d dz23_migration_cycle -v ON_ERROR_STOP=1 <<'SQL'
          GRANT CONNECT ON DATABASE dz23_migration_cycle TO dz23_migrator, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
          GRANT CREATE ON DATABASE dz23_migration_cycle TO dz23_migrator;
          GRANT USAGE, CREATE ON SCHEMA public TO dz23_migrator;
          GRANT USAGE ON SCHEMA public TO dz23_app;
          GRANT USAGE ON SCHEMA public TO dz23_rotation_verifier;
          GRANT USAGE ON SCHEMA public TO dz23_omnichannel_worker;
          ALTER DEFAULT PRIVILEGES FOR ROLE dz23_migrator IN SCHEMA public
            GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dz23_app;
          ALTER DEFAULT PRIVILEGES FOR ROLE dz23_migrator IN SCHEMA public
            GRANT USAGE, SELECT ON SEQUENCES TO dz23_app;
          SQL
          printf '%s\n' 'localhost:5432:dz23_migration_cycle:dz23_migrator:dz23_migrator_password' >> /tmp/dz23_pgpass
```

2. No passo "Prove tenant isolation against PostgreSQL": acrescentar ` tests/migration-cycle.integration.test.ts` ao
   fim da lista do `npm test -- --run ...` e, no `env:` do passo,
   `MIGRATION_CYCLE_DATABASE_URL: postgresql://dz23_migrator@localhost:5432/dz23_migration_cycle`.

Sem mudança em `FORWARD_MIGRATIONS` (nenhuma migração nova).

### 5.6 Recusas acrescentadas pela F3-FIX8 (`c2c24b11` → FIX8)

- `20261203001500` (DDA): recusa com boleto guardado — `DZ23_F3_DDA_DOWN_HAS_ROWS`, à prova de RLS (saiu da DW-04).
- `20261128130000`: recusa também item `inbound_received` **pendente** (`DZ23_F0_DOWN_HAS_ROWS:fila do worker com item pendente`).
- `20261128140000`: recusa também `outbound_send` **pendente** (`DZ23_F0_DOWN_HAS_ROWS:envio pendente na fila`); drenar a fila e parar o worker dedicado antes.
- `20261128220000`: **ordem inversa obrigatória** — recusa enquanto `20261128240000_billing_webhook_claim_token_restrictive_marker.sql` está em `schema_migrations` (`DZ23_F0_DOWN_DEPENDENT_MIGRATION`).
- `20261203001795`: o down tira o EXECUTE de `dz23_scheduler`/`dz23_rotation_verifier`/`dz23_omnichannel_worker` antes de conferir (antes abortava com `DZ23_F3_FIX7A_DOWN_FUNCTION_EXPOSED`).
- Ciclo up → down → up com 83 migrações: 25/25 verde (evidencias/F03/FIX8).
