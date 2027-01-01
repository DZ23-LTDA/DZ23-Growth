# DZ23 Internal Routes

## Objetivo

Rotas internas podem ser registradas apenas para testes, desenvolvimento controlado e integracoes internas explicitamente aprovadas. Elas nao sao endpoints publicos de producao.

## Configuracao

Variaveis:

```text
INTERNAL_ROUTES_ENABLED=false
INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS=test,development
```

Regras:

- Rotas internas gerais nunca registram em `production`, mesmo com `INTERNAL_ROUTES_ENABLED=true`.
- Em `production`, Sofia interna so registra quando `INTERNAL_ROUTES_ENABLED=true`, `production` estiver em `INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS` e houver `INTERNAL_ROUTES_ALLOWED_IPS` ou `INTERNAL_ROUTES_ALLOWED_CIDRS` explicito.
- `test` registra apenas quando `INTERNAL_ROUTES_ENABLED=true` e o ambiente estiver em `INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS`.
- `development` segue a mesma regra de flag explicita.
- default e `false`.

## Plugin

Arquivo:

```text
api/src/plugins/internal-routes.ts
```

O plugin registra:

- `POST /api/internal/auth/refresh`
- `POST /api/internal/storage/upload`
- `POST /api/internal/ai-memory/index`
- `POST /api/internal/ai-memory/search`
- `GET /api/internal/companies/:companyId/context`
- `GET /api/internal/users/me/context`
- `POST /api/internal/sofia/forget`
- `POST /api/internal/sofia/route`
- `POST /api/internal/sofia/log`
- `POST /api/internal/sofia/queue`
- `POST /api/internal/sofia/adapter/evolution`

O adapter Evolution dos verticais exige `X-Internal-Service-Name`, o token dedicado
do vertical e `X-Idempotency-Key: sofia-outbox:<uuid>`. O Core só responde `200`
depois que Sofia terminou o processamento e confirmou a entrega (ou reconheceu
uma mensagem já concluída). Falha transitória responde `503`, preserva a chave
para retry do outbox e não grava o inbound como concluído antes da entrega.

Essas rotas usam os handlers estruturais de `api/src/routes/internal` e as factories request-scoped de `api/src/composition`.

Em `production`, as rotas internas da Sofia só são registradas via rede interna, network policy e `X-Internal-Service-Token`.

## Internal Auth Refresh Endpoint

`POST /api/internal/auth/refresh` exercita a rotacao estrutural de refresh token sem criar endpoint publico de login.

Ele exige:

- `INTERNAL_ROUTES_ENABLED=true`
- ambiente `test` ou `development`
- network policy valida
- `X-Internal-Service-Token` valido
- body com `sessionId`
- body com `refreshToken`
- `attemptId` opcional: identifica o pedido e permite repetir a mesma resposta por 10 segundos

Ele nao exige JWT de usuario porque refresh pode ocorrer quando o access token ja expirou.

Fluxo:

```text
requireInternalNetwork
requireInternalService
validate body
SessionsService.validateSession
JwtTokenIssuer.issueTokenPair
SessionsService.rotateRefreshToken
success envelope
```

Garantias:

- refresh token novo e opaco
- somente hash do refresh novo e persistido
- reuse do refresh antigo revoga a sessao, menos quando o mesmo pedido repete em ate 10 segundos
- sessao revogada/expirada falha
- resposta nunca inclui hash
- erros nao retornam refresh token, hash, service token ou headers

Erros normalizados:

- `AUTH_REFRESH_INVALID`
- `AUTH_REFRESH_REUSED`
- `AUTH_REFRESH_SESSION_EXPIRED`
- `AUTH_REFRESH_SESSION_REVOKED`

## First Protected Endpoint

`POST /api/internal/ai-memory/search` e o primeiro endpoint interno exercitado de ponta a ponta.

Ele exige:

- `INTERNAL_ROUTES_ENABLED=true`
- ambiente `test` ou `development`
- network policy valida
- `X-Internal-Service-Token` valido
- `Authorization: Bearer` valido
- `MembershipContext` resolvido
- permissao `ai:memory:read`
- `TenantContext` resolvido
- `RequestSecurityContext`
- `AuditRequestContext` injetado no use case

Em `production`, a rota nunca e registrada, mesmo se a flag vier habilitada.

## Companies Context Endpoint

`GET /api/internal/companies/:companyId/context` valida contexto de empresa de ponta a ponta.

Ele exige:

- `INTERNAL_ROUTES_ENABLED=true`
- ambiente `test` ou `development`
- network policy valida
- `X-Internal-Service-Token` valido
- `Authorization: Bearer` valido
- `MembershipContext` resolvido
- permissao `company:read`
- `TenantContext` resolvido
- `companyId` compatível com tenant e membership

O handler usa `CompaniesService.validateCompanyAccess()` e retorna envelope padrao sem secrets, headers, tokens ou membership bruto.

## Users Me Context Endpoint

`GET /api/internal/users/me/context` valida o contexto autenticado do usuario atual.

Ele exige:

- `INTERNAL_ROUTES_ENABLED=true`
- ambiente `test` ou `development`
- network policy valida
- `X-Internal-Service-Token` valido
- `Authorization: Bearer` valido
- `UserContext` ativo
- `MembershipContext` resolvido
- permissao `user:read:self`
- `TenantContext` resolvido

O handler retorna somente:

- `userId`
- `name`
- `status`
- `tenantId`
- `companyIds`
- role efetiva
- `requestId`

Ele nao retorna e-mail, token, headers, claims brutas, secrets ou membership bruto.

## Tenant Context

Rotas internas estruturais usam `TenantContext` resolvido pela composition layer.

O body/schema pode conter `tenantId` e `companyId` por compatibilidade contratual, mas esses campos nao sao fonte de autoridade. O handler cria o use case request-scoped e usa:

```text
useCase.tenantContext.identity.tenantId
useCase.tenantContext.identity.companyId
```

Qualquer divergencia entre payload e contexto confiavel e bloqueada antes de executar Storage, AI Memory ou Sofia Forget.

Service token interno nao substitui contexto de tenant. Um internal service sem tenant confiavel nao pode trocar tenant por payload.


## Seguranca

- Network policy e executada antes do service token.
- ProtectedRoutePolicy continua obrigatorio.
- `X-Internal-Service-Token` e obrigatorio para `/api/internal/*`.
- JWT de usuario sozinho nao acessa rota interna.
- Service token sozinho nao substitui JWT quando a rota exige ator humano.
- A rota interna de refresh e excecao controlada: exige service token, mas nao JWT de usuario.
- Auth/RBAC executam antes do use case.
- Production safety bloqueia rotas internas gerais em producao.
- Sofia interna em producao exige allowlist explicita de rede e service token; URL publica deve responder `404` ou `403`.
- Health/version continuam publicos.
- Tokens, cookies, headers sensiveis, buffers e secrets nao sao retornados em erros.
- Storage usa `objectBodyRef` e nao aceita `buffer` bruto em JSON.

Ordem obrigatoria:

```text
network policy
internal service auth
JWT/RBAC quando necessario
handler
```

## Dependencias

O plugin usa os services ja decorados no Fastify:

- `app.storage`
- `app.storageAudit`
- `app.aiMemory`
- `app.aiMemoryAudit`
- `app.sofiaForgetAudit`
- `app.sofiaForgetIdempotency`
- `app.users`
- `app.sessions`

Em testes, esses services permanecem desconectados/mockaveis. Nenhum banco real, MinIO real ou Qdrant real e exigido.

## Internal Service Auth

O plugin `api/src/plugins/internal-auth.ts` decora:

- `request.isInternalService`
- `request.internalService`

Rotas internas registradas usam `requireInternalService()` como `preHandler`.

## Internal Network Policy

O plugin `api/src/plugins/internal-network.ts` decora:

- `app.internalNetworkPolicy`
- `request.internalNetworkSource`

Rotas internas registradas usam `requireInternalNetwork()` antes de `requireInternalService()`.

Configuracao:

- `INTERNAL_ROUTES_ALLOWED_IPS`
- `INTERNAL_ROUTES_ALLOWED_CIDRS`
- `INTERNAL_TRUST_PROXY_HEADERS`
- `INTERNAL_TRUSTED_PROXY_CIDRS`

`x-forwarded-for` so e aceito quando o proxy remoto esta em CIDR confiavel.

Erros possiveis:

- `INTERNAL_SERVICE_AUTH_REQUIRED`
- `INTERNAL_SERVICE_INVALID_TOKEN`
- `INTERNAL_SERVICE_NOT_ALLOWED`
- `INTERNAL_NETWORK_FORBIDDEN`
- `INTERNAL_NETWORK_INVALID_IP`
- `INTERNAL_NETWORK_UNTRUSTED_PROXY`

## Futuro

Antes de habilitar qualquer nova rota real fora de test/dev:

- revisar exposicao de rede
- adicionar observabilidade por rota
- definir autenticacao de servico para chamadas internas
- definir rate limit especifico
- decidir se as rotas continuam internas ou viram API publica versionada
