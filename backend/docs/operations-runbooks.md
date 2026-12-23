# DZ23 Operations Runbooks

## Deploy

1. Confirm the target Git commit.
2. Run the local release gate from the repository root before deploying. This
   mirrors CI for frontend, backend, bundle hygiene, coverage, secrets, env
   examples, migration validation, dependency audit, secret-rotation
   attestation, TLS certificate smoke and public smoke:

```bash
npm run release:validate
```

3. Deploy API and frontend in Coolify. Suba também os processos em segundo plano: veja
   [Processo de integrações](#processo-de-integrações-lojas-e-webhooks-f7).
4. Confirm SSL is still owned by the intended proxy and not by a competing
   native Nginx/Certbot service. Use `backend/docs/ssl-oci-letsencrypt-runbook.md`.
5. Validate:

```bash
curl -fsS https://api.dz23.com.br/api/health
curl -fsS https://api.dz23.com.br/api/live
curl -fsS https://api.dz23.com.br/api/ready
curl -fsS https://api.dz23.com.br/api/version
```

6. Run inside the API container:

```bash
npm run production:check
npm run db:migration:status
```

7. Run the public frontend/API smoke from the frontend workspace. This does not
   require credentials and validates public domains, SPA fallback routes,
   checkout and checkout-success routes, required security headers,
   service-worker cache policy, immutable cache for versioned assets, public
   API readiness and Billing plan listing:

```bash
npm run smoke:public
```

Run the TLS certificate smoke whenever DNS, proxy, Coolify domains or native
SSL are changed. It fails if any public certificate is invalid, does not match
the host, cannot be parsed or has less than 30 days of validity:

```bash
npm run smoke:tls
```

To override hosts or the expiry threshold:

```bash
TLS_SMOKE_HOSTS=www.dz23.com.br,dz23.com.br,api.dz23.com.br \
TLS_SMOKE_MIN_VALID_DAYS=30 \
npm run smoke:tls
```

8. Run the authenticated browser E2E smoke with secure runtime credentials.
   This command reuses the production Playwright smoke and does not print
   password, token or cookie values. Prefer a temporary password file instead
   of placing the password directly in the shell command. It validates real
   login, `/api/auth/me`, `/api/auth/sessions`, refresh, logout,
   Billing/License dashboard, Stripe checkout, and Marketplace persistence
   through `/api/modules`:

```bash
E2E_AUTH_EMAIL=<secure-runtime-value> E2E_AUTH_PASSWORD_FILE=placeholder-secure-temp-file npm run smoke:e2e:prod
```

To verify the command wiring without credentials:

```bash
npm run smoke:e2e:prod -- --dry-run
```

9. Run authenticated API smoke with secure runtime credentials when needed.
   Prefer `AUTH_PASSWORD_FILE` over `AUTH_PASSWORD`:

```bash
API_BASE_URL=https://api.dz23.com.br \
AUTH_EMAIL=<secure-runtime-value> \
AUTH_PASSWORD_FILE=placeholder-secure-temp-file \
npm --prefix backend run production:smoke
```

10. Run the go-live sales smoke before opening paid traffic. By default this
    command reuses the backend production smoke, validates public API health,
    Billing plans and optional public site URLs, and skips actions that create
    Stripe Checkout Sessions:

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_SITE_URLS=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br \
npm run smoke:go-live:sales
```

To validate the self-service sales path end-to-end up to Stripe Checkout
Session creation, enable the public checkout smoke explicitly. The output is
sanitized and does not print owner e-mail, Stripe session id, checkout URL,
password, token or cookie values:

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_CHECKOUT=true \
SMOKE_PUBLIC_PLAN_CODE=professional \
SMOKE_PUBLIC_BILLING_INTERVAL=monthly \
npm run smoke:go-live:sales
```

When reusing a known owner e-mail only to verify duplicate protection before a
Stripe session is created, expect the controlled conflict:

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_CHECKOUT=true \
SMOKE_PUBLIC_EXPECT_CONFLICT=true \
SMOKE_PUBLIC_OWNER_EMAIL=<secure-runtime-value> \
npm run smoke:go-live:sales
```

11. Before public go-live, rotate exposed provider secrets, set the private
    runtime attestation variables described in
    `backend/docs/secret-rotation-go-live.md`, and run the root rotation gate:

```bash
npm run security:rotation
```

For the final production gate, set `REQUIRE_SECRET_ROTATION_ATTESTATION=true`
in the API runtime. With that flag enabled, `npm run production:check` fails
closed if enabled provider scopes are missing rotation attestation.

12. For the final public release attempt, run the stricter go-live gate from
    the repository root. It refuses to start without authenticated smoke
    credentials and secret-rotation attestation, then runs local release
    validation, production readiness, migration status and public/authenticated
    production smoke:

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_SITE_URLS=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br \
AUTH_EMAIL=<secure-runtime-value> \
AUTH_PASSWORD_FILE=placeholder-secure-temp-file \
SECRET_ROTATION_ATTESTED_AT=placeholder-rotation-iso-timestamp \
SECRET_ROTATION_ATTESTED_SCOPES=placeholder-comma-separated-explicit-rotated-scopes \
npm run go-live:validate
```

Set `GO_LIVE_SMOKE_CHECKOUT=true` only when this run is allowed to create a real
Stripe Checkout Session. The command prints only whether sensitive envs are set,
never their values.

### Processo de integrações: lojas e webhooks (F7)

Sem este processo os pedidos das lojas não viram venda e os webhooks não são entregues. A API não faz esse trabalho.

1. Crie um processo com a mesma imagem e a mesma versão da API, sem porta pública. Comando, a partir da raiz do repositório
   (dentro do contêiner do backend, `npm run worker:integracoes`):

```bash
npm --prefix backend run worker:integracoes
```

2. Use as mesmas variáveis da API. Confira em especial:

| Variável | Para quê |
| --- | --- |
| `DATABASE_SCHEDULER_URL` | Papel do agendador, que lista as empresas. Sem ela o processo não atende ninguém |
| `JWT_SECRET` | Tem de ser **igual** ao da API: abre as credenciais das lojas e o segredo de cada webhook |
| `AUDIT_IP_SALT` | Igual ao da API, para a trilha de auditoria |
| `WEBHOOK_RETENTION_DAYS` | Dias que o histórico de entregas fica guardado: de 7 a 365, padrão 30 |

3. Dê pelo menos 45 segundos entre o pedido de parada (`SIGTERM`) e o encerramento forçado. O processo termina os envios que
   já começaram, em até 40 segundos.
4. Aplique as migrações antes de subir a versão nova. Pode haver mais de um processo ao mesmo tempo: eles dividem o trabalho.
5. Para conferir, rode uma rodada só (sai com código 0 quando nada falha) e veja o cartão "Rotinas automáticas de lojas e
   webhooks" na saúde das integrações:

```bash
npm --prefix backend run worker:integracoes -- --once
```

## Rollback

1. Stop new deploy attempts.
2. Restore the previous working image in Coolify.
3. Do not run destructive migrations.
4. Validate health and readiness.
5. Run `smoke:public`, `smoke:e2e:prod` and authenticated API smoke.
6. Record incident notes with commit, time, symptom and rollback result.

## Backup

Minimum production backup policy:

- PostgreSQL: daily logical backup and pre-migration backup.
- Redis: persistence enabled if used for critical session/rate-limit state.
- MinIO: bucket versioning or snapshot backup for `dz23-storage`.
- Qdrant: snapshot before schema/collection changes.

Before migrations:

```bash
npm run db:migration:status
```

Confirm a database backup exists before:

```bash
npm run db:migration:run
```

### Índices criados sem CONCURRENTLY (F5)

O motor aplica cada migração dentro de uma transação, então estes índices são criados com `CREATE INDEX` comum e
travam escrita na tabela enquanto são montados. Em base pequena (implantação nova) isso é instantâneo; em base já
populada, aplique estas migrações fora do horário de movimento:

- `20261213001050_f5_venda_origem_os.sql`: `uq_sales_documents_service_order` em `public.sales_documents`.
- `20261213001100_f5_evento_contabil_estoque.sql`: `accounting_events_one_reversal_key_f5` em `public.accounting_events`
  (esta migração usa `lock_timeout` curto: com fila de trava ela falha rápido em vez de parar a API; basta rodar de novo
  num momento calmo).

Não crie esses índices à mão antes: as migrações usam `CREATE UNIQUE INDEX` sem `IF NOT EXISTS` e falhariam com o
índice já existente. Meça o tamanho das duas tabelas antes (`SELECT count(*)`) para escolher a janela.

## Disaster Recovery

Quarterly restore rehearsal:

1. Restore PostgreSQL backup into an isolated database.
2. Restore MinIO objects into an isolated bucket.
3. Restore or recreate Qdrant collections.
4. Start API with isolated envs.
5. Run `production:check`, `db:migration:status`, `smoke:public`, `smoke:e2e:prod` and `production:smoke`.
6. Record RTO, RPO and blockers.

## Observability

Required dashboards:

- API uptime and latency.
- `/api/ready` dependency status.
- Auth login failures and rate limits.
- Billing webhook failures and duplicate events.
- Sofia message errors, human handoff and dedupe.
- Storage permission errors.
- Qdrant/AI Memory availability.

Required tools:

- Grafana for dashboards.
- Prometheus or compatible metrics scraper for API/container metrics.
- Loki for centralized logs.
- Uptime Kuma for external HTTP checks.

## Incident Response

Severity 1:

- API down.
- Auth broken.
- Billing checkout/webhook broken.
- Data isolation risk.
- Secret exposure.

Immediate actions:

1. Freeze deploys.
2. Preserve logs.
3. Rotate exposed secrets.
4. Roll back if caused by latest deploy.
5. Validate smoke before declaring recovery.

## LGPD

Minimum operational controls:

- Audit authentication, session, billing, storage and Sofia events.
- Never store raw tokens, passwords or provider secrets in logs.
- Honor deletion/anonymization only through approved backend workflow.
- Keep evidence of export/delete requests and operator actions.
