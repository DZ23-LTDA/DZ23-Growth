# DZ23 Database Core

## Objetivo

O Database Core define a camada oficial de acesso a banco da plataforma DZ23. Este bloco nao cria tabelas, migrations de negocio, CRUD, usuarios, empresas, tenants, storage, filas, Supabase ou Redis client.

Toda comunicacao futura com PostgreSQL deve passar por esta camada.

## Arquitetura

Estrutura criada em `api/src/database`:

- `connection`: client Drizzle e ping tecnico.
- `pool`: configuracao e gerencia do pool `pg`.
- `health`: health check e latencia.
- `migration`: engine estrutural com runner, status e validate.
- `seed`: engine estrutural sem dados.
- `transaction`: manager para transacoes e transacoes aninhadas.
- `repository`: base repository abstrata.
- `database.service.ts`: fachada oficial para abrir conexao, health, metricas e shutdown.

## Tenant-Aware Repository Contracts

O Bloco 46 adiciona os contratos oficiais para repositories multi-tenant.

Arquivos:

- `api/src/database/repository/base.repository.ts`
- `api/src/database/repository/tenant-aware.repository.ts`
- `api/src/database/repository/index.ts`

Contratos:

- `TenantAwareRepository`
- `TenantRepositoryContext`
- `TenantScopedQuery`
- `TenantScopedMutation`
- `TenantQueryGuard`
- `TenantMutationGuard`
- `TenantAwareBaseRepository`

Helpers:

```text
assertTenantScopedQuery(context, query)
assertTenantScopedMutation(context, mutation)
```

Regras obrigatorias:

- toda query futura precisa receber `TenantContext`
- toda query precisa carregar `tenantId` scoped
- mutation precisa receber `TenantContext`
- mutation company-scoped exige `companyId`
- `companyId` precisa bater com a company resolvida ou estar em `allowedCompanyIds`
- `platform_owner` nao pula isolamento de tenant automaticamente
- system operation exige `TenantContext.systemOperation`, policy `allowSystemOperation` e flag explicita na operacao
- cross-tenant e bloqueado antes de qualquer chamada ao banco

`TenantAwareBaseRepository` deve ser a base para repositories futuros que acessarem Drizzle. Este bloco nao cria tabela de negocio, CRUD, endpoint, migration nova ou conexao com banco real.

## Tenant-Aware Audit Repositories

O Bloco 47 migra os repositories tecnicos de auditoria para aceitar `TenantContext` nas operacoes persistentes:

- `StorageAuditRepository`
- `AiMemoryAuditRepository`
- `SofiaForgetAuditRepository`
- `SofiaForgetIdempotencyRepository`

Regras aplicadas:

- `record`/`save` exigem `TenantContext`
- `listByTenant` nao pode consultar tenant diferente do contexto
- `listByObjectKey`, `listByMemoryDocumentId`, `listBySourceObjectKey`, `listByTarget` e `listByStatus` filtram pelo tenant quando recebem contexto
- idempotency `get`, `exists`, `save` e `deleteExpired` passam por guard tenant-aware
- `companyId`, quando presente, e validado contra a company do contexto ou `allowedCompanyIds`

Para preservar testes historicos e ambientes de desenvolvimento, chamadas legadas sem contexto continuam normalizadas internamente quando o proprio payload contem tenant. O contrato novo, entretanto, e o caminho oficial para codigo futuro: sempre passar `TenantContext` explicitamente.

Nenhuma migration nova foi criada. As colunas existentes `tenant_id` e `company_id` ja eram suficientes para aplicar isolamento estrutural.

## Drizzle

O Drizzle oficial usa `drizzle-orm/node-postgres` sobre `pg.Pool`. Ainda nao existe schema de negocio. O client e criado por `DatabaseService` e deve ser injetado nos repositorios futuros.

## Pool

Configuravel por ambiente:

- `DATABASE_POOL_MAX`
- `DATABASE_POOL_MIN`
- `DATABASE_IDLE_TIMEOUT`
- `DATABASE_CONNECTION_TIMEOUT`
- `DATABASE_STATEMENT_TIMEOUT`
- `DATABASE_SSL`

Metricas expostas:

- `configuredMin`
- `configuredMax`
- `poolSize`
- `activeConnections`
- `idleConnections`
- `waitingConnections`
- `uptime`

## Retry e Timeout

O pool usa timeout de conexao e timeout de statement via `pg`. A camada de retry esta centralizada no `DatabaseService` com:

- `DATABASE_RETRY_ATTEMPTS`
- `DATABASE_RETRY_BACKOFF`

Neste bloco, o health retorna `disconnected` quando o banco nao responde, sem derrubar a API.

## Transactions

`TransactionManager` define a estrutura para:

- transacao principal via `run`
- contexto transacional
- transacao aninhada estrutural via `nested`

Nenhuma regra de negocio usa transacoes neste bloco.

## Migration Engine

Arquivos criados:

- `migration.engine.ts`
- `runner.ts`
- `status.ts`
- `validate.ts`
- `scripts/.gitkeep`

Scripts disponiveis:

- `npm run db:migration:status`
- `npm run db:migration:validate`
- `npm run db:migration:run`

Nao ha migrations de negocio. O validator aceita apenas arquivos `.sql` com padrao `YYYYMMDDHHMMSS_nome.sql`.

Migration tecnica atual:

- `20260701190000_storage_audit_events.sql`
- `20260701200000_ai_memory_audit_events.sql`
- `20260701210000_sofia_forget_audit_events.sql`
- `20260701220000_sofia_forget_idempotency_records.sql`
- `20260701230000_membership_core.sql`
- `20260702000000_users.sql`
- `20260702010000_user_credentials.sql`
- `20260702020000_auth_login_attempts.sql`
- `20260702030000_auth_sessions.sql`
- `20260702040000_auth_session_audit_events.sql`
- `20260702050000_account_flow_tokens.sql`
- `20260705030000_company_settings.sql`

Essa migration cria a tabela tecnica `storage_audit_events` para auditoria de Storage. Ela nao cria CRUD, endpoint publico, regra de negocio, auth ou dados seed.
Essa segunda migration cria a tabela tecnica `ai_memory_audit_events` para auditoria de AI Memory. Ela tambem nao cria CRUD, endpoint publico, regra de negocio, auth, chatbot, Qdrant real ou dados seed.
Essa terceira migration cria a tabela tecnica `sofia_forget_audit_events` para auditoria de solicitacoes de esquecimento da Sofia. Ela nao executa delete fisico, nao cria endpoint publico, nao conecta Qdrant real e nao cria dados seed.
Essa quarta migration cria a tabela tecnica `sofia_forget_idempotency_records` para idempotencia de operacoes futuras de esquecimento. Ela nao executa delete fisico, nao cria endpoint publico, nao grava idempotency key em texto puro e nao cria dados seed.
Essa quinta migration cria as tabelas tecnicas de membership, tenants e companies. Ela nao cria CRUD publico, login ou dados seed.
Essa sexta migration cria a tabela tecnica `users` para o Users Engine. Ela nao cria login, password hash, refresh token, endpoint publico, CRUD ou dados seed.
Essa setima migration cria a tabela tecnica `user_credentials` para hashes de senha separados da tabela `users`. Ela nao cria endpoint publico, login produtivo, token real, session persistence ou dados seed.
Essa oitava migration cria a tabela tecnica `auth_login_attempts` para tentativas de login com hashes de e-mail, IP e user-agent. Ela nao cria endpoint publico, login produtivo, token real ou dados seed.
Essa nona migration cria a tabela tecnica `auth_sessions` para persistencia estrutural de sessoes. Ela nao cria endpoint publico, login produtivo, refresh token produtivo ou dados seed.
Essa decima migration cria a tabela tecnica `auth_session_audit_events` para auditoria estrutural de sessoes e refresh. Ela nao armazena token bruto, refresh hash bruto, headers brutos ou dados seed.
Essa decima primeira migration cria as tabelas tecnicas `auth_password_reset_tokens`, `auth_otp_challenges` e `auth_claim_tokens`. Ela armazena somente hashes de tokens/OTP, TTL, tentativas e lifecycle timestamps, sem dados seed.
Essa migration de company settings cria a tabela `company_settings` para dados editaveis de perfil operacional da empresa, separada da tabela canonica `companies`. Ela e tenant/company scoped, possui soft delete, auditoria de created/updated by e indice unico ativo por empresa, sem armazenar secrets ou dados de autenticacao.

## Storage Audit Integration

O Storage usa `StorageAuditRepositoryFactory` para decidir a implementacao oficial de auditoria:

- `DrizzleStorageAuditRepository` quando o `DatabaseService.health()` retornar `connected`.
- `InMemoryStorageAuditRepository` como fallback em `development` e `test`.
- status `STORAGE_AUDIT_UNAVAILABLE` quando o banco estiver desconectado em `production`.

A integracao passa pelo `DatabaseService`; nenhum modulo de Storage deve abrir conexao direta fora do Database Core.

## AI Memory Audit Persistence

AI Memory usa a porta `AiMemoryAuditRepository` para persistencia estrutural de eventos de indexacao e busca.

Implementacao persistente:

- `DrizzleAiMemoryAuditRepository`
- `DrizzleAiMemoryAuditPersistenceClient`
- `AiMemoryAuditRepositoryFactory`
- `AiMemoryAuditService`
- tabela `ai_memory_audit_events`

Indices criados:

- `tenant_id`
- `module`
- `action`
- `status`
- `created_at`
- `memory_document_id`
- `source_object_key`

A tabela persiste somente dados minimizados:

- identificadores tecnicos
- acao/status/modulo/sensibilidade
- collection/document/source object key
- hash da query
- contadores de resultado
- chaves de metadata
- codigo de erro normalizado

Ela nao deve gravar texto bruto, query bruta, vetor de embedding, valores de metadata ou secrets. Falhas de banco sao normalizadas como `AI_MEMORY_AUDIT_UNAVAILABLE`.

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `AI_MEMORY_AUDIT_UNAVAILABLE`.

`GET /api/ready` expoe `aiMemoryAudit.status`, `aiMemoryAudit.repository`, `aiMemoryAudit.databaseStatus` e `aiMemoryAudit.error` quando aplicavel.

## Sofia Forget Audit Persistence

Sofia Forget usa a porta `SofiaForgetAuditRepository` para persistencia estrutural de eventos de esquecimento.

Implementacao persistente:

- `DrizzleSofiaForgetAuditRepository`
- `DrizzleSofiaForgetAuditPersistenceClient`
- `SofiaForgetAuditRepositoryFactory`
- `SofiaForgetAuditService`
- tabela `sofia_forget_audit_events`

Indices criados:

- `tenant_id`
- `company_id`
- `user_id`
- `scope`
- `status`
- `target_id`
- `module`
- `created_at`

A tabela persiste somente dados minimizados:

- tenant/company/user/request id
- scope/status
- target type e target id
- modulo/sensibilidade
- flags de autorizacao e delete fisico
- reason/error code
- chaves de metadata
- timestamp

Ela nao deve gravar conteudo bruto, query bruta, embeddings, secrets ou valores de metadata sensivel. Falhas de banco sao normalizadas como `SOFIA_FORGET_AUDIT_UNAVAILABLE`.

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `SOFIA_FORGET_AUDIT_UNAVAILABLE`.

`GET /api/ready` expoe `sofiaForgetAudit.status`, `sofiaForgetAudit.repository`, `sofiaForgetAudit.databaseStatus` e `sofiaForgetAudit.error` quando aplicavel.

## Sofia Forget Idempotency Persistence

Sofia Forget usa a porta `SofiaForgetIdempotencyRepository` para persistir o resultado idempotente das solicitacoes de esquecimento.

Implementacao persistente:

- `DrizzleSofiaForgetIdempotencyRepository`
- `DrizzleSofiaForgetIdempotencyPersistenceClient`
- `SofiaForgetIdempotencyRepositoryFactory`
- `SofiaForgetIdempotencyService`
- tabela `sofia_forget_idempotency_records`

Campos principais:

- `tenant_id`
- `user_id`
- `scope`
- `target_type`
- `target_id`
- `idempotency_key_hash`
- `request_hash`
- `result_status`
- `result_payload`
- `created_at`
- `updated_at`
- `expires_at`

Indices criados:

- unique por `tenant_id`, `user_id`, `scope`, `target_type`, `target_id`, `idempotency_key_hash`
- `tenant_id`
- `user_id`
- `scope`
- `target_id`
- `created_at`
- `expires_at`

Seguranca:

- a idempotency key nunca e persistida em texto puro
- somente `idempotency_key_hash` SHA-256 e salvo
- `request_hash` evita gravar request bruto
- `result_payload` e sanitizado antes de persistir
- secrets, conteudo bruto, buffer e dados sensiveis nao devem entrar na tabela

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `SOFIA_FORGET_IDEMPOTENCY_UNAVAILABLE`.

`GET /api/ready` expoe `sofiaForgetIdempotency.status`, `sofiaForgetIdempotency.repository`, `sofiaForgetIdempotency.databaseStatus` e `sofiaForgetIdempotency.error` quando aplicavel.

## Seed Engine

`SeedEngine` existe apenas como estrutura. Nao ha dados seed neste bloco.

Script:

- `npm run db:seed`

## Health

`GET /api/ready` inclui `database`. Se o banco estiver indisponivel ou ainda nao existir, a resposta permanece 200 para o endpoint de readiness estrutural, com:

```json
{
  "database": {
    "status": "disconnected",
    "latencyMs": null
  }
}
```

## Shutdown

O graceful shutdown chama `DatabaseService.shutdown()` antes de fechar o Fastify. Hoje isso encerra o pool `pg` quando ele tiver sido inicializado. Redis e outros clients continuam fora do escopo deste bloco.

## Tenant-Aware Runtime Contracts

Repositories tecnicos e futuros repositories de dominio devem receber `TenantContext` antes de qualquer leitura ou escrita.

O Bloco 48 reforca que Storage, AI Memory e Sofia nao usam `tenantId` solto como autoridade primaria. Isso reduz risco de:

- query ou persistencia cross-tenant
- audit event com tenant adulterado
- idempotency scope calculado com tenant errado
- collection Qdrant criada no tenant errado
- object key S3/MinIO com prefixo de outro tenant

`TenantAwareBaseRepository` e os guards tenant-aware continuam sendo a barreira obrigatoria para novas portas persistentes.

## Membership Persistence

O Membership Engine agora possui schema Drizzle e migration tecnica para:

- `tenants`
- `companies`
- `tenant_memberships`
- `company_memberships`

Indices e uniques principais:

- `tenants.slug`
- `companies tenant_id + slug`
- `tenant_memberships tenant_id + user_id`
- `company_memberships tenant_id + company_id + user_id`
- indices auxiliares por `tenant_id`, `company_id`, `user_id`, `role` e `status`

`DrizzleMembershipRepository` nao deve ser usado sem `TenantContext`. A persistencia real ainda nao e conectada a fluxos HTTP ou auth runtime.

## Membership Service Lifecycle

`MembershipRepositoryFactory` integra Membership ao `DatabaseService`:

- `connected`: repository Drizzle.
- `disconnected` em `development`/`test`: fallback in-memory seguro.
- `disconnected` em `production`: `MEMBERSHIP_UNAVAILABLE`.

`GET /api/ready` inclui `membership` para reportar status sem conectar banco real durante testes locais.

## Initial Platform Owner Seed

O primeiro `platform_owner` da plataforma e criado por command CLI, nao por endpoint publico:

```text
npm run platform:owner:create
npm run platform:owner:create:dry-run
```

O command usa as tabelas tecnicas existentes:

- `tenants`
- `companies`
- `users`
- `user_credentials`
- `tenant_memberships`
- `company_memberships`

Ele nao cria migration nova. A senha entra apenas via variavel de ambiente, e o hash Argon2id e gravado por `CredentialsService`.

Valores obrigatorios:

- `PLATFORM_OWNER_EMAIL`
- `PLATFORM_OWNER_NAME`
- `PLATFORM_OWNER_PASSWORD`
- `PLATFORM_TENANT_NAME`
- `PLATFORM_TENANT_SLUG`
- `PLATFORM_COMPANY_NAME`
- `PLATFORM_COMPANY_SLUG`

Em `production`, `PLATFORM_OWNER_CREATE_CONFIRM=yes` e obrigatorio.

O output do command e seguro e nao imprime senha, hash, token ou secret.

## Companies Service Lifecycle

O Companies Engine usa a tabela tecnica `companies` criada na migration de membership core.

Componentes:

- `DrizzleCompanyPersistenceClient`
- `DrizzleCompanyRepository`
- `CompanyRepositoryFactory`
- `CompaniesService`

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `COMPANIES_UNAVAILABLE`.

Todas as consultas recebem `TenantContext` e passam por guards tenant-aware antes de chamar o persistence client.

`GET /api/ready` expoe `companies.status`, `companies.repository`, `companies.databaseStatus` e `companies.error` quando aplicavel.

## Company Settings Persistence

Configuracoes editaveis de empresa usam tabela dedicada:

- `company_settings`

Campos principais:

- `tenant_id`
- `company_id`
- `cnpj`
- `segment`
- `phone`
- `email`
- `website`
- `address`
- `city`
- `state`
- `country`
- `business_hours`
- `created_by`
- `updated_by`
- `created_at`
- `updated_at`
- `deleted_at`

Regras:

- o nome canonico da empresa continua em `companies.name`
- `company_settings` nao armazena tokens, senhas, hashes de autenticacao ou headers
- existe apenas um registro ativo por `tenant_id + company_id`
- acesso publico passa por `TenantContext`, `MembershipContext` e permissao `workspace:data:read/write`
- testes isolados podem usar repository in-memory; runtime production usa Drizzle/PostgreSQL

Endpoints:

- `GET /api/companies/:id/settings`
- `PATCH /api/companies/:id/settings`

## Users Service Lifecycle

O Users Engine usa a tabela tecnica `users`.

Componentes:

- `DrizzleUserPersistenceClient`
- `DrizzleUserRepository`
- `UserRepositoryFactory`
- `UsersService`
- `registerUsersPlugin`

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `USERS_UNAVAILABLE`.

Schema tecnico:

- `id`
- `email`
- `name`
- `status`
- `avatar_url`
- `created_at`
- `updated_at`

Indices:

- unique `email`
- `email`
- `status`
- `created_at`

Este schema nao contem `password_hash`, refresh token, session token, provider secret ou qualquer credencial.

`GET /api/ready` expoe `users.status`, `users.repository`, `users.databaseStatus` e `users.error` quando aplicavel.

## Auth Credentials Persistence

Credenciais de autenticacao usam tabela separada:

- `user_credentials`

Schema tecnico:

- `id`
- `user_id`
- `password_hash`
- `password_algorithm`
- `password_version`
- `status`
- `created_at`
- `updated_at`
- `rotated_at`
- `last_verified_at`

Indices:

- unique `user_id`
- `user_id`
- `status`
- `password_algorithm`

Componentes:

- `DrizzleCredentialPersistenceClient`
- `DrizzleCredentialRepository`
- `CredentialRepositoryFactory`
- `InMemoryCredentialRepository`
- `CredentialsService`
- `registerCredentialsPlugin`

Regras:

- `users` continua sem `password_hash`
- `password_hash` nunca deve aparecer em logs, erros ou respostas
- senha bruta nunca deve ser armazenada
- somente credencial `active` pode ser verificada
- `inactive`, `revoked` e `rotating` bloqueiam autenticacao estrutural

`AuthenticateUserUseCase` pode receber `CredentialsService` e `PasswordVerifier` para validar a senha antes de resolver membership. Ainda nao ha endpoint publico, login produtivo, token real ou refresh token.

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `CREDENTIALS_UNAVAILABLE`.

`GET /api/ready` expoe `credentials.status`, `credentials.repository`, `credentials.databaseStatus` e `credentials.error` quando aplicavel.

## Auth Attempts Persistence

Tentativas de login usam tabela tecnica:

- `auth_login_attempts`

Schema tecnico:

- `id`
- `email_hash`
- `tenant_id`
- `user_id`
- `ip_hash`
- `user_agent_hash`
- `status`
- `reason_code`
- `created_at`

Indices:

- `email_hash`
- `tenant_id`
- `user_id`
- `status`
- `created_at`

Componentes:

- `DrizzleAuthAttemptPersistenceClient`
- `DrizzleAuthAttemptRepository`
- `AuthAttemptRepositoryFactory`
- `AuthAttemptsService`
- `registerAuthAttemptsPlugin`

Regras:

- e-mail bruto nunca deve ser persistido
- IP bruto nunca deve ser persistido
- user-agent bruto nunca deve ser persistido
- hashes usam SHA-256 sobre valores normalizados
- senha, token e headers nunca entram nas tentativas
- falhas de persistencia sao normalizadas como `AUTH_ATTEMPTS_UNAVAILABLE`

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `AUTH_ATTEMPTS_UNAVAILABLE`.

`GET /api/ready` expoe `authAttempts.status`, `authAttempts.repository`, `authAttempts.databaseStatus` e `authAttempts.error` quando aplicavel.

## Account Flow Persistence

Fluxos de conta usam tabelas tecnicas separadas:

- `auth_password_reset_tokens`
- `auth_otp_challenges`
- `auth_claim_tokens`

Componentes:

- `DrizzleAccountFlowPersistenceClient`
- `DrizzleAccountFlowRepository`
- `AccountFlowRepositoryFactory`
- `AccountFlowService`
- `registerAccountFlowsPlugin`

Indices principais:

- reset token hash unico
- claim token hash unico
- user/status/expires/created para reset
- email hash/purpose/status/expires/created para OTP
- tenant/company/status/expires/created para claim

Regras:

- token de reset nunca e persistido bruto
- OTP nunca e persistido bruto
- claim token nunca e persistido bruto
- somente hashes SHA-256 entram nas tabelas
- TTL e obrigatorio
- `attempts` e `max_attempts` habilitam rate-limit estrutural
- `consumed_at` e `revoked_at` controlam lifecycle
- reset confirm rotaciona credencial via `CredentialsService`
- registro cria credencial estrutural via `CredentialsService`

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `ACCOUNT_FLOWS_UNAVAILABLE`.

`GET /api/ready` expoe `accountFlows.status`, `accountFlows.repository`, `accountFlows.databaseStatus` e `accountFlows.error` quando aplicavel.

## Auth Session Persistence

Sessoes de autenticacao usam tabela tecnica:

- `auth_sessions`

Schema tecnico:

- `id`
- `user_id`
- `tenant_id`
- `company_id`
- `role`
- `status`
- `refresh_token_hash`
- `refresh_token_version`
- `device_label`
- `ip_hash`
- `user_agent_hash`
- `created_at`
- `updated_at`
- `expires_at`
- `revoked_at`
- `last_used_at`
- `rotated_at`

Indices:

- `user_id`
- `tenant_id`
- `company_id`
- `status`
- `expires_at`
- `created_at`
- unique parcial em `refresh_token_hash` quando nao nulo

Componentes:

- `DrizzleSessionPersistenceClient`
- `DrizzleSessionRepository`
- `SessionRepositoryFactory`
- `SessionsService`
- `registerSessionsPlugin`

Regras:

- refresh token nunca e persistido em texto claro
- somente `refresh_token_hash` pode ser armazenado
- IP bruto e user-agent bruto nao sao armazenados
- erros sao normalizados como `SESSIONS_UNAVAILABLE`
- `production` nao usa fallback in-memory silencioso
- `development` e `test` podem usar fallback in-memory quando o banco estiver desconectado

`AuthenticateUserUseCase` pode receber `SessionsService` e `JwtTokenIssuer` para criar uma sessao persistivel estrutural apos autenticar usuario, credencial e membership. Ainda nao ha endpoint publico, login produtivo, cookie ou refresh token produtivo.

`GET /api/ready` expoe `sessions.status`, `sessions.repository`, `sessions.databaseStatus` e `sessions.error` quando aplicavel.

## Auth Session Audit Persistence

Auditoria de sessoes e refresh usa tabela tecnica:

- `auth_session_audit_events`

Schema tecnico:

- `id`
- `user_id`
- `tenant_id`
- `company_id`
- `session_id`
- `action`
- `status`
- `reason_code`
- `request_id`
- `ip_hash`
- `user_agent_hash`
- `created_at`

Indices:

- `session_id`
- `user_id`
- `tenant_id`
- `action`
- `status`
- `created_at`

Componentes:

- `DrizzleAuthSessionAuditPersistenceClient`
- `DrizzleAuthSessionAuditRepository`
- `AuthSessionAuditRepositoryFactory`
- `AuthSessionAuditService`
- `registerAuthSessionAuditPlugin`

Acoes oficiais:

- `session_created`
- `session_validated`
- `session_expired`
- `session_revoked`
- `session_revoke_all_requested`
- `refresh_requested`
- `refresh_rotated`
- `refresh_reused`
- `refresh_failed`

Regras:

- access token nunca e gravado
- refresh token nunca e gravado
- refresh hash nunca e gravado na auditoria
- headers brutos nunca sao gravados
- IP e user-agent entram somente como hash quando disponiveis
- falhas de persistencia sao normalizadas como `AUTH_SESSION_AUDIT_UNAVAILABLE`

Integracao com `DatabaseService`:

- `connected`: usa repository Drizzle.
- `disconnected` em `development`/`test`: usa fallback in-memory.
- `disconnected` em `production`: nao usa fallback silencioso e retorna `AUTH_SESSION_AUDIT_UNAVAILABLE`.

`GET /api/ready` expoe `authSessionAudit.status`, `authSessionAudit.repository`, `authSessionAudit.databaseStatus` e `authSessionAudit.error` quando aplicavel.

## Auth Session Retention And Cleanup

O Bloco 72 adiciona contratos estruturais de retencao e limpeza para sessoes e auditoria de auth.

Contratos:

- `SessionRetentionPolicy`
- `SessionCleanupInput`
- `SessionCleanupResult`
- `SessionAuditRetentionPolicy`
- `RevokeAllUserSessionsInput`
- `RevokeAllUserSessionsResult`
- `AuthSessionCleanupJob`
- `AuthSessionAuditCleanupJob`

Regras:

- sessoes ativas expiradas podem ser marcadas como `expired`
- sessoes `revoked` sao mantidas por janela de auditoria
- eventos regulares de auditoria podem ser limpos apos a janela padrao
- eventos criticos como `refresh_reused` mantem retencao maior
- retencao zero ou curta demais para eventos criticos e bloqueada
- nenhum job real e agendado ou executado neste bloco
- nenhuma conexao com banco real e necessaria para os testes

Metodos estruturais:

- `SessionsService.expireOldSessions(now)`
- `SessionsService.cleanupExpiredSessions(now)`
- `SessionsService.revokeAllUserSessions(input)`
- `AuthSessionAuditService.cleanupOldEvents(now)`
- `AuthSessionAuditService.listCriticalEvents()`

## Public Auth Login

`POST /api/auth/login` e o primeiro endpoint publico de autenticacao. Ele cria sessoes por `SessionsService`, registra tentativas por `AuthAttemptsService`, verifica credenciais por `CredentialsService` e emite auditoria `session_created` por `AuthSessionAuditService`.

A rota nao cria tabelas, seed data, cadastro, refresh publico ou conexao direta com banco de producao. Em `development` e `test`, as factories existentes podem usar fallback in-memory quando o banco estiver desconectado. Em `production`, os repositories persistentes configurados continuam obrigatorios.

## Public Auth Refresh

`POST /api/auth/refresh` rotaciona refresh tokens publicamente sem exigir access token valido. A rota valida sessao, detecta reuse, revoga a sessao quando houver reuse, emite novo access token, retorna novo refresh token opaco e persiste somente o hash via `SessionsService`.

Auditoria esperada:

- `refresh_requested`
- `refresh_rotated`
- `refresh_reused`
- `refresh_failed`

A rota nao grava token bruto, refresh hash em auditoria, headers brutos ou secrets. A estrategia futura de producao deve mover refresh token para cookie HttpOnly Secure SameSite com protecao CSRF antes da integracao frontend definitiva.

## Public Auth Logout

`POST /api/auth/logout` revoga a sessao autenticada atual. A rota exige Bearer token valido, valida que o `sessionId` do body corresponde ao `sessionId` autenticado e impede revogacao de sessao de outro usuario.

Quando `revokeAllDevices=true`, `SessionsService.revokeAllUserSessions(input)` revoga todas as sessoes ativas do usuario autenticado e registra `session_revoke_all_requested` alem dos eventos `session_revoked`.

Sessao atual ja revogada retorna sucesso idempotente controlado. Erros nao expõem bearer token, refresh token, hashes, headers brutos ou secrets.

## Public Auth Me And Sessions

`GET /api/auth/me` retorna contexto seguro do usuario autenticado, tenant, companies, memberships, permissoes derivadas e sessao atual.

`GET /api/auth/sessions` lista somente sessoes ativas do usuario autenticado. A sessao atual e marcada comparando o `sessionId` das claims com o id da sessao. Metadados de dispositivo sao sanitizados; IP e user-agent brutos nunca sao retornados, apenas hints curtos derivados de hash quando existirem.

## Public Device Session Management

`PATCH /api/auth/sessions/:sessionId` permite renomear o label seguro de uma sessao/dispositivo do usuario autenticado. A rota valida Bearer token, sessao atual ativa, ownership da sessao alvo e sanitiza `deviceLabel` antes de persistir em `auth_sessions.device_label`.

`DELETE /api/auth/sessions/:sessionId` revoga uma sessao especifica do usuario autenticado. Se a sessao alvo for a sessao atual, o comportamento equivale a logout daquele dispositivo. Sessao de outro usuario e bloqueada.

Auditoria:

- `session_device_renamed`
- `session_revoked`

Nenhuma resposta retorna access token, refresh token, refresh hash, claims brutas, headers, cookies ou secrets.

## Billing

Billing usa `20260703000000_billing_core.sql` para o schema Stripe-ready. O schema e tenant/company scoped e inclui customers, plans, subscriptions, subscription items, licenses, invoices, webhook ledger, usage counters, payment attempts, billing events e subscription audit.

`npm run billing:plans:seed` deve ser executado apos a migration para popular os planos oficiais de forma idempotente. Em producao, Billing usa repository Drizzle quando o database esta conectado; fallback in-memory e permitido somente em development/test.
