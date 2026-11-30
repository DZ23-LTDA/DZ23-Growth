# DZ23 Internal Service Auth

## Objetivo

`Internal Service Auth` autentica chamadas tecnicas para `/api/internal/*` sem reutilizar o JWT de usuarios.

Essa camada identifica servicos internos. Ela nao autentica usuario humano e nao substitui RBAC.

## Header

```text
X-Internal-Service-Token
X-Internal-Service-Name
X-Idempotency-Key: sofia-outbox:<uuid> # obrigatório no adapter Evolution
```

Nao e JWT. O token e comparado com configuracao local usando comparacao segura.

## Configuracao

```text
INTERNAL_SERVICE_TOKEN=placeholder-internal-service-token-at-least-32-chars
INTERNAL_SERVICE_NAME=dz23-internal
INTERNAL_SERVICE_ALLOWED_NAMES=dz23-internal
```

`X-Internal-Service-Name` is optional for legacy same-service calls and then defaults to `INTERNAL_SERVICE_NAME`. Cross-service callers must send it. A named caller is authenticated only with its bound token; the shared `INTERNAL_SERVICE_TOKEN` cannot impersonate another named service.

Somente placeholders devem existir em arquivos versionados. O token real deve ser configurado no cofre/ambiente do runtime futuro.

## Provider

Estrutura:

```text
api/src/security/internal-auth/
```

Tipos:

- `InternalServiceIdentity`
- `InternalServiceClaims`
- `InternalServiceAuthConfig`
- `InternalServiceValidationResult`

Provider:

- `authenticate(request)`
- `validateToken(token)`
- `validateService(claims)`
- `buildServiceIdentity(claims)`

## Fastify Decorators

O plugin `api/src/plugins/internal-auth.ts` decora:

- `request.isInternalService`
- `request.internalService`

Quando o header nao existe, a request continua normal e anonima do ponto de vista de servico interno.

## Guard

```text
requireInternalService(request)
```

Erros:

- `INTERNAL_SERVICE_AUTH_REQUIRED`
- `INTERNAL_SERVICE_INVALID_TOKEN`
- `INTERNAL_SERVICE_NOT_ALLOWED`

Os erros nao retornam token, headers ou secrets.

## Regra de Rotas Internas

Rotas `/api/internal/*` registradas pelo plugin interno exigem:

1. Network policy permitida.
2. `X-Internal-Service-Token` valido.
3. `ProtectedRoutePolicy`/RBAC valido.

JWT de usuario sozinho nao acessa rota interna.

Service token sozinho nao autentica usuario. Quando a policy exigir ator humano, ainda e necessario JWT valido.

## Network Policy

Service auth nao substitui allowlist de rede. Antes do token interno, as rotas internas passam por `requireInternalNetwork()`.

`x-forwarded-for` so e considerado quando `INTERNAL_TRUST_PROXY_HEADERS=true` e o proxy remoto estiver em `INTERNAL_TRUSTED_PROXY_CIDRS`.

## Production Safety

Mesmo com service auth configurado, rotas internas continuam condicionadas a:

- `INTERNAL_ROUTES_ENABLED=true`
- ambiente permitido em `INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS`
- em producao, somente as rotas Sofia permitidas por `shouldRegisterSofiaInternalRoutes`, com allowlist de rede explicita

Production nao registra rotas internas neste bloco.
