# Worker do outbox de e-mail — deploy, rollback e operação

**Serviço:** `dz23-outbox-worker`
**Código:** `api/src/scheduler/password-reset-outbox.main.ts` + `api/src/auth/account-flows/password-reset-outbox.*`
**Imagem:** `backend/Dockerfile.worker`
**Por que existe:** em produção (2026-11-09) a API respondia `accepted` ao pedido de reset e nenhum e-mail saía; não havia quem lesse a fila.

---

## 1. O que foi encontrado antes de construir

| # | achado | evidência |
|---|---|---|
| 1 | `dz23_api.users` **sem GRANT** para `dz23_app`/`dz23_scheduler` | `information_schema.table_privileges` vazio; `psql` devolve `permission denied for table users` |
| 2 | `auth_password_reset_request_outbox` existe em produção **sem migration no repositório** | 0 ocorrências no repo; DDL medido no serviço |
| 3 | `normalizeAccountFlowError` **engolia a causa** | devolvia `new AccountFlowsUnavailableError()` sem `cause` |
| 4 | o fluxo do repo **não usava o outbox** | `account-flow.service.ts` chama o dispatcher direto |

**Os quatro foram tratados:** (1) e (2) pela migration `20261109120000_account_flow_grants_and_outbox_worker.sql`; (3) pelo fix no `normalizeAccountFlowError`; (4) pelo worker novo.

---

## 2. A migration (aplicar ANTES de ligar o worker)

```bash
cd backend
npm run build
DATABASE_URL=postgresql://<migrator>@<host>/postgres npm run db:migration:run
```

**Precisa rodar como `dz23_migrator`** — é o dono das tabelas; `dz23_app` não pode conceber GRANT? Pode conceder o que possui, mas o padrão do projeto é migrator.

**O que ela faz:**

1. `GRANT SELECT, INSERT, UPDATE ON dz23_api.users TO dz23_app` — destrava login, reset e OTP;
2. `GRANT SELECT ON dz23_api.users TO dz23_scheduler` — o worker acha o destinatário;
3. `GRANT SELECT, UPDATE ON ...outbox TO dz23_scheduler` — o worker lê e reserva;
4. `GRANT SELECT, INSERT, UPDATE ON ...auth_password_reset_tokens TO dz23_scheduler` — cria o token;
5. `GRANT SELECT` nas 10 tabelas de auditoria sem leitura para o app (diagnóstico);
6. **asserções** que falham a migration se qualquer grant não tiver efeito.

**Verificação (depois):**

```sql
SELECT has_table_privilege('dz23_app', 'dz23_api.users', 'SELECT') AS app_le_users,
       has_table_privilege('dz23_scheduler', 'dz23_api.auth_password_reset_request_outbox', 'UPDATE') AS sched_atualiza_outbox;
-- esperado: true | true
```

**Rollback:** `migration/down/20261109120000_account_flow_grants_and_outbox_worker.down.sql`.
**Atenção:** reverter o `GRANT` em `users` restaura o defeito. Só em ambiente descartável.

---

## 3. Deploy do worker (Coolify, serviço novo — não mexe na API)

| campo | valor |
|---|---|
| build | `Dockerfile.worker` (contexto `backend/`) |
| comando | `node dist/api/src/scheduler/password-reset-outbox.main.js` |
| healthcheck | `GET /health` na porta `3334` |
| réplicas | **1** (o lease protege contra duplicidade, mas 1 evita trabalho à toa) |
| restart | `unless-stopped` |

**Variáveis obrigatórias:**

```
DATABASE_URL             (app)
DATABASE_SCHEDULER_URL   (dz23_scheduler)  ** obrigatório **
RESEND_API_KEY           (provedor de e-mail)
SMTP_FROM
APP_PUBLIC_URL
```

**Opcionais:** `OUTBOX_WORKER_INTERVAL_MS` (15000), `OUTBOX_WORKER_BATCH_SIZE` (10), `OUTBOX_WORKER_LEASE_MS` (60000), `OUTBOX_WORKER_MAX_ATTEMPTS` (5), `OUTBOX_WORKER_HEALTH_PORT` (3334).

**Sem `DATABASE_SCHEDULER_URL` o worker não sobe** (`getSchedulerClient` lança `DATABASE_SCHEDULER_URL_REQUIRED`) — é de propósito: rodar com o papel do app não enxerga o outbox.

---

## 4. Ordem de aplicação (segura)

```
1. backup do banco                     (4/4 já existe)
2. aplicar a migration                 (aditiva; só concede)
3. conferir os 2 has_table_privilege   (a seção 2)
4. subir o worker                      (1 réplica)
5. conferir GET /health -> 200
6. testar o "Esqueceu a senha?" com uma conta real
7. conferir o outbox: state='sent' e completed_at preenchido
```

**Se o passo 6 falhar:** o worker está parado ou sem lease. Ver `/health` (`pending`/`leased`/`age`), e o log (`event: outbox.*`, sem e-mail nem token).

---

## 5. Rollback

| cenário | ação |
|---|---|
| worker com erro | parar o serviço no Coolify. **A API continua** — o pedido de reset fica na fila, sem efeito colateral |
| migration com problema | rodar o `down`. Só revoga GRANT; não apaga dado |
| e-mail duplicado | o lease + `attempt_count` impedem reenvio enquanto o worker vivo; se duplicou, checar 2 réplicas |
| fila travada | `UPDATE ... SET lease_id=NULL WHERE state='leased' AND lease_expires_at < now()` — o `reclaimExpiredLeases` já faz isso a cada rodada |

**O worker não escreve no fluxo de login nem nas sessões: parar ele não derruba autenticação.**

---

## 6. Operação

**Health:** `GET :3334/health` → `{ ok, pending, leased, failed, backlog, oldestDue, checkedAt }`.
`ok=false` quando há linha pendente há mais de 5 minutos. **Não** é liveness do processo — é "a fila está sendo drenada?".

**Log:** JSON de uma linha, `service: dz23-outbox-worker`, eventos `outbox.claimed`, `outbox.sent`, `outbox.retry`, `outbox.failed`, `outbox.ignored`, `outbox.lease_reclaimed`, `outbox.tick`, `outbox.tick_failed`. **Nunca** e-mail, token, hash ou corpo do e-mail (há teste que falha se vazar).

**Retry:** `attempt_count` incrementa no claim; falha transitória volta com `30s × 2^(n-1)`, teto 15 min; `attempt_count > maxAttempts` vira `failed`. `RECIPIENT_NOT_FOUND` vira `ignored` (retentar não resolve).

**Idempotência:** `state='leased'` + `lease_id` + `lease_expires_at` + `FOR UPDATE SKIP LOCKED`. Dois workers nunca pegam a mesma linha; worker morto libera o lease no vencimento.

---

## 7. Testes

```bash
cd backend

# unitário (sem banco): estado, backoff, mascaramento
npx vitest run tests/password-reset-outbox-worker.test.ts --maxWorkers=1

# regressão do incidente: a causa do erro sobrevive ao embrulho
npx vitest run tests/account-flow-error-cause.test.ts --maxWorkers=1

# integração com Postgres real (DDL medido em produção)
docker compose -f docker-compose.worker-qa.yml up -d db
QA_DATABASE_URL=postgresql://placeholder_user:placeholder_password@127.0.0.1:55433/qa \
  npx vitest run tests/password-reset-outbox-worker.integration.test.ts --maxWorkers=1
```

**Resultado medido (2026-11-09):** unitário **15/15**, integração **7/7**, typecheck **0 erros**.

---

## 8. Isolamento (não rodar no host de produção)

O worker foi executado **fora do host 150**: Postgres descartável em container local + receptor de e-mail falso. Nenhuma credencial de produção foi usada, nenhum e-mail saiu, e nenhum runner do GitHub Actions rodou no servidor.

**Para o CI:** o job de integração precisa de um serviço `postgres:17-alpine` próprio (o repo já tem o padrão no job do PG). **Não** apontar para o banco de produção.
