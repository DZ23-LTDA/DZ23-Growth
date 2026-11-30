# Frontend API Integration Contracts DZ23

Este documento define o contrato REST oficial para integracao do frontend enterprise DZ23. Ele nao cria CRUD, nao altera frontend, nao altera Stripe/Billing e nao ativa endpoints de dominio ainda nao implementados.

## Envelope Padrao

Toda resposta HTTP deve usar o envelope:

```json
{
  "success": true,
  "data": {},
  "error": null,
  "meta": {},
  "requestId": "request-example",
  "timestamp": "2026-07-02T00:00:00.000Z"
}
```

Erro canonico:

```json
{
  "success": false,
  "data": null,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed.",
    "details": {}
  },
  "meta": {},
  "requestId": "request-example",
  "timestamp": "2026-07-02T00:00:00.000Z"
}
```

Os aliases legados `code`, `message` e `details` podem existir temporariamente para compatibilidade de testes e clientes antigos, mas o frontend novo deve consumir `error.code`, `error.message` e `error.details`.

## Modulos Contratados

- Auth
- Users
- Companies
- Membership
- Tenant
- Workspace
- Notifications
- Contracts
- Storage
- AI
- Sofia

## Endpoints Publicos Atuais

Auth:

- `POST /api/auth/login`
- `POST /api/auth/refresh`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/auth/sessions`
- `PATCH /api/auth/sessions/:sessionId`
- `DELETE /api/auth/sessions/:sessionId`

System:

- `GET /api/health`
- `GET /api/live`
- `GET /api/ready`
- `GET /api/version`

## Autenticacao

- Endpoints publicos sem sessao: `POST /api/auth/login`, `POST /api/auth/refresh`, health/live/ready/version.
- Endpoints autenticados: usar `Authorization: Bearer <access-token-placeholder>`.
- O refresh token nunca deve ser logado, persistido em claro ou enviado em query string.

## Paginacao

Listagens futuras devem aceitar:

- `page`: inteiro, minimo `1`
- `pageSize`: inteiro, minimo `1`, maximo `100`

Resposta paginada deve usar `meta.pagination`:

```json
{
  "meta": {
    "pagination": {
      "page": 1,
      "pageSize": 20,
      "totalItems": 0,
      "totalPages": 0,
      "hasNextPage": false,
      "hasPreviousPage": false
    }
  }
}
```

## Filtros E Ordenacao

Padrao para listagens futuras:

- filtros simples por query string: `status`, `tenantId`, `companyId`, `module`, `createdFrom`, `createdTo`
- busca textual: `q`
- ordenacao: `sort`, no formato `field:asc` ou `field:desc`
- campos permitidos devem ser allowlisted por endpoint
- filtros de tenant/company nunca sao fonte de autoridade; o backend deve usar `TenantContext` e `MembershipContext`

## Erros Oficiais

Categorias iniciais:

- `VALIDATION_ERROR`
- `AUTH_REQUIRED`
- `AUTH_INVALID_TOKEN`
- `AUTH_PERMISSION_DENIED`
- `SESSION_EXPIRED`
- `SESSION_REVOKED`
- `ROUTE_NOT_FOUND`
- `METHOD_NOT_ALLOWED`
- `RATE_LIMIT_EXCEEDED`
- `INTERNAL_SERVER_ERROR`

Regras:

- nunca retornar token, hash, senha, secrets, headers brutos ou claims brutas
- `requestId` sempre deve aparecer no erro
- `details` pode conter erros de validacao, mas sem valores sensiveis

## Contratos Por Modulo

Users:

- contexto autenticado via `GET /api/auth/me`
- `GET /api/users`
- `GET /api/users/:id`
- `POST /api/users/invitations`
- `PATCH /api/users/:id/membership`
- `GET /api/auth/invitations/:token/preview`
- `POST /api/auth/invitations/:token/accept`
- listagem e detalhe retornam usuario seguro sem senha/hash/token e incluem `membershipRole` e `membershipStatus`
- `POST /api/users/invitations` exige autenticacao, `workspace:data:write`, company no escopo do membership e aceita `email`, `name`, `companyId` opcional e `role` (`company_admin`, `manager`, `operator`, `viewer`). A resposta cria/reusa usuario `pending` e memberships `invited`, gera um link de aceite de uso unico e nunca armazena token bruto, senha temporaria, hash, token ou header bruto.
- `PATCH /api/users/:id/membership` aceita somente membership existente da empresa autenticada e pode atualizar `role` (`company_admin`, `manager`, `operator`, `viewer`) e/ou `status` (`active`, `invited`, `suspended`, `disabled`, `revoked`)
- a rota bloqueia self-change, membros protegidos (`tenant_owner`, `company_owner`, `platform_owner`, `system`), usuarios fora da company e atores sem `workspace:data:write`
- `GET /api/auth/invitations/:token/preview` valida o token de convite sem autenticar, retorna somente e-mail/nome/status seguro do usuario pendente e contexto tenant/company minimo para a tela de aceite.
- `POST /api/auth/invitations/:token/accept` valida senha pela policy oficial, grava apenas hash Argon2 em `user_credentials`, ativa usuario/memberships convidados e consome o convite. Token reutilizado, expirado, revogado ou aceito retorna erro sanitizado.

Companies:

- `GET /api/companies`
- `GET /api/companies/:id`
- `PATCH /api/companies/:id`
- `GET /api/companies/:id/settings`
- `PATCH /api/companies/:id/settings`
- contexto de company via membership/tenant
- `PATCH /api/companies/:id` exige autenticacao, `workspace:data:write` e company no escopo do membership; aceita apenas `name` e `slug`, atualizando o registro canonico de `companies`
- settings usa RBAC, tenant isolation e envelope canonico
- `companies.name` continua sendo dado canonico da empresa, nao um campo livre de settings

Membership e Tenant:

- frontend nunca deve assumir tenant por header livre
- tenant/company devem vir do contexto autenticado

Workspace:

- futuro agregador de contexto do usuario, tenant, company, permissoes e feature flags

Notifications:

- futuras listagens devem ser paginadas e filtradas por status/tipo

Contracts:

- futuros documentos/contratos devem usar storage seguro e auditoria

Storage:

- uploads publicos ainda nao estao expostos
- signed URLs devem respeitar TTL e policy por modulo

AI e Sofia:

- nenhuma rota publica de memoria/forget esta ativa neste contrato
- futuras rotas devem usar RBAC, TenantContext, audit context e redaction

## OpenAPI

Arquivo oficial:

```text
docs/openapi/dz23-frontend-api.openapi.json
```

O Swagger runtime tambem possui componentes comuns para `ApiSuccessEnvelope`, `ApiErrorEnvelope` e `PaginationMeta`.

## Frontend Auth SDK

Pacote compartilhado usado pelos clientes TypeScript:

```text
packages/api-client/
```

O SDK tipa e valida em runtime os envelopes REST de Auth:

- `ApiEnvelope`
- `ApiErrorEnvelope`
- `LoginRequest`
- `LoginResponse`
- `RefreshRequest`
- `RefreshResponse`
- `LogoutRequest`
- `MeResponse`
- `SessionListResponse`
- `DeviceSession`

Client principal:

- `AuthApiClient.login()`
- `AuthApiClient.refresh()`
- `AuthApiClient.logout()`
- `AuthApiClient.me()`
- `AuthApiClient.listSessions()`
- `AuthApiClient.revokeSession()`
- `AuthApiClient.renameSession()`

O client nunca registra token em log e transforma `error.code`, `error.message` e `requestId` em `AuthApiClientError` seguro.
