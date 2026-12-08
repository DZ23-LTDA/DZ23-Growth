# Plano F3-DOWNS — `down/` para as migrações da F0 que não têm par

- **Situação:** plano (09/12/2026, F3-PRE). Nada foi alterado em migração.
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
