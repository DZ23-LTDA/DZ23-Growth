# PostgreSQL roles and RLS rollout

DZ23 uses separate PostgreSQL credentials for schema ownership and API traffic:

- `DATABASE_MIGRATION_URL`: a migration-only login that owns schema objects;
- `DATABASE_URL`: the API login, created with `NOSUPERUSER NOBYPASSRLS` and without table ownership.
- `DATABASE_SCHEDULER_URL`: a restricted scheduler login with no table DML grants; the application uses it only for the two data-minimizing scope discovery functions.

The container applies migrations first and removes `DATABASE_MIGRATION_URL` from the environment before Fastify starts. Production readiness requires three distinct database roles so ordinary requests cannot enumerate cross-tenant scheduler scopes.

## Estatística depois de importação grande

O login da API não é dono das tabelas e, por isso, não pode rodar `ANALYZE` (o Postgres só avisa e pula a tabela). Ele continua assim: ao fim de uma importação por planilha a API apenas avisa pelo canal `dz23_import_statistics`, com o nome do destino e nenhum dado de empresa. Quem atualiza a estatística é a rotina abaixo, com o login de migração, em processo separado da API:

- `npm run db:estatisticas:importacao`: uma vez, nas tabelas de importação com 500 ou mais linhas mexidas (para agendar ou rodar à mão);
- `npm run db:estatisticas:importacao -- --ouvir`: fica de pé e atualiza a cada importação gravada. **Desligado por padrão: não ligar em produção até existir o papel dedicado descrito abaixo.**

Sem a rotina nada quebra: a manutenção automática do Postgres atualiza sozinha em cerca de 1 minuto quando mais de 10% da tabela mudou. Nada no projeto sobe a rotina: nem a API, nem o contêiner, nem o CI.

**Pendência (papel dedicado).** O modo `--ouvir` deixaria o login de migração, dono de todo o esquema, conectado o tempo todo num segundo processo. Antes de ligá-lo em produção é preciso um papel só para a estatística, sem ser dono das tabelas e sem ler os dados (no Postgres 17, o privilégio `MAINTAIN` só nas tabelas de `IMPORT_STATISTICS_TABLES`), e trocar por ele a conferência de papel de `assertStatisticsRole`. Até lá, em produção, use só a execução única, à mão ou agendada, que abre a conexão, atualiza e fecha.

## Provisioning by the database administrator

Use passwords from the secret manager. Never place them in Git, shell history, build arguments, browser configuration, or application logs.

```sql
CREATE ROLE dz23_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '<secret-manager-value>';
CREATE ROLE dz23_app LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '<secret-manager-value>';
CREATE ROLE dz23_scheduler LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '<secret-manager-value>';

GRANT CONNECT ON DATABASE dz23 TO dz23_migrator, dz23_app, dz23_scheduler;
GRANT CREATE ON DATABASE dz23 TO dz23_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO dz23_migrator;
GRANT USAGE ON SCHEMA public TO dz23_app;

ALTER DEFAULT PRIVILEGES FOR ROLE dz23_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dz23_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dz23_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO dz23_app;
```

For an existing database, also grant access to objects created before default privileges were installed:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dz23_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dz23_app;
```

Before switching the URLs, transfer ownership of pre-existing DZ23 application
tables, standalone sequences and non-extension routines in `public` to
`dz23_migrator`. Do not use `REASSIGN OWNED BY postgres`: the cluster
administrator also owns PostgreSQL-required objects and PostgreSQL correctly
rejects transferring those objects. Take and validate a complete database dump
first, change only application objects, and verify that trigger functions such
as `record_workspace_activity` are owned by `dz23_migrator` before deployment.

Verify the runtime role before deployment:

```sql
SELECT rolname, rolsuper, rolbypassrls, rolinherit
FROM pg_roles
WHERE rolname IN ('dz23_app', 'dz23_migrator', 'dz23_scheduler');

SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
       pg_get_userbyid(c.relowner) AS owner
FROM pg_class c
WHERE c.relname IN (
  'tenant_assets',
  'tenant_asset_audit_events',
  'tenant_branding',
  'tenant_branding_audit_events',
  'workspace_records',
  'workspace_activity_events'
);
```

All three roles must report `rolsuper=false`, `rolbypassrls=false`, and `rolinherit=false`. The API and scheduler roles must not own protected tables; the migration role owns them. All protected tables must report both RLS flags as `true`.

## Request-scoped database access

Repositories for protected tables must execute through `DatabaseService.withTenantScope`. It starts a transaction and applies `dz23.tenant_id` and `dz23.company_id` with transaction-local `set_config`. Missing context returns no rows and rejects writes. The context disappears on commit or rollback, preventing tenant data from leaking through reused pool connections.

The enforced waves cover tenant assets, branding, workspace records, and their audit trails. Workspace activity is append-only to the API role: reads are tenant-scoped, writes come from the hardened database trigger, and update/delete privileges are revoked. Update events keep only a safe summary and a redacted list of changed top-level fields; credential, token, personal-document, contact, and address fields are excluded. Cross-tenant scheduling uses the separate scheduler role and two functions that return only tenant/company pairs.

## PostgreSQL integration fixtures

Database integration tests must use separate credentials for runtime behavior and fixture administration. `TENANT_DATABASE_INTEGRATION_URL` and `OPERATIONAL_ONBOARDING_DATABASE_INTEGRATION_URL` use the restricted application role. `TENANT_MIGRATION_DATABASE_INTEGRATION_URL` and `OPERATIONAL_ONBOARDING_MIGRATION_DATABASE_INTEGRATION_URL` use the migration owner only to create and remove deterministic fixture rows. A suite is skipped unless both URLs are present; it must never fall back to seeding identity tables through the application pool.

The operational onboarding suite also requires `OPERATIONAL_ONBOARDING_DATABASE_ISOLATED=true`. It seeds both tenant scopes itself and removes them after the assertion, including append-only audit fixtures under the migration owner. The removed `OPERATIONAL_ONBOARDING_DATABASE_FIXTURES_PRESEEDED` switch was not evidence that fixtures existed and must not be reintroduced.
