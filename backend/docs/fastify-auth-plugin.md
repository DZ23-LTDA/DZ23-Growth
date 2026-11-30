# DZ23 Fastify Auth Plugin

## Objetivo

O Fastify Auth Plugin cria a camada estrutural de autenticacao por request. Ele extrai `Authorization: Bearer`, valida o JWT, valida o usuario ativo via `UsersService`, resolve `MembershipContext`, cria `AuthContext`, gera `AuthenticatedActor` e decora o request para uso futuro por rotas e guards.

Este bloco nao cria login, endpoint publico de negocio ou protecao de rotas existentes.

## Arquivos

- `api/src/plugins/auth.ts`
- `api/src/security/auth/auth-plugin.types.ts`
- `api/src/security/auth/auth-guards.ts`
- `api/src/security/auth/auth-errors.ts`

## Request Decorators

Todo request recebe:

- `request.authenticated`
- `request.actor`
- `request.authContext`
- `request.userContext`
- `request.membershipContext`

Estados:

- sem `Authorization`: `authenticated=false`
- `Bearer` valido com usuario ativo e membership resolvido: `authenticated=true`, `actor`, `authContext`, `userContext` e `membershipContext` preenchidos
- `Bearer` valido com `sessionId`: a sessao precisa estar ativa antes de resolver membership
- `Bearer` valido sem `sessionId`: permitido apenas em modo legado controlado fora de `production`
- `Bearer` valido com usuario inexistente, suspenso, bloqueado, pendente ou inativo: erro `AUTH_USER_*`
- `Bearer` valido sem membership: request permanece nao autenticado; rotas protegidas falham nos guards
- header/token invalido: erro padronizado

## Guards

Helpers oficiais:

- `optionalAuthentication(request)`
- `requireAuthentication(request)`
- `requirePermission(request, permission, context)`

`requirePermission` usa `RbacPolicyEvaluator` e injeta `request.membershipContext` no contexto RBAC quando disponivel.

## Protected Route Policy

Rotas futuras devem declarar uma policy antes de aplicar guards.

Modos oficiais:

- `public`
- `optional`
- `authenticated`
- `permission`

O registry inicial marca apenas rotas de sistema como publicas. Rotas futuras sem policy explicita devem ser negadas por padrao quando `applyRoutePolicy` for usado.

## Internal Protected Contracts

Existem contratos internos para Storage, AI Memory e Sofia Forget em `api/src/routes/internal`.

Eles nao sao registrados no app por padrao. Quando um endpoint interno for criado, o fluxo esperado e:

```text
validar schema Zod
applyRoutePolicy
factory request-scoped
use case com AuditRequestContext
successResponse
```

Permissoes novas adicionadas ao RBAC:

- `storage:upload`
- `storage:read`
- `storage:delete`
- `ai:memory:index`
- `ai:memory:read`

Health/version continuam publicos. Qualquer rota interna sem policy explicita deve permanecer negada por default.

Registro controlado:

- `INTERNAL_ROUTES_ENABLED=false` por default.
- `test` e `development` podem registrar com flag true.
- `production` nunca registra, mesmo com flag true.

O plugin de rotas internas usa os mesmos guards e RBAC do Fastify Auth Plugin.

## Request Security Context

Rotas futuras podem chamar:

```text
buildRequestSecurityContext(request)
```

O helper usa `request.userContext`, `request.membershipContext`, `request.actor`, `request.authContext`, `request.id`, IP e user-agent para montar um contexto auditavel. Membership e a fonte preferencial para tenant/company, o user context e incluido apenas de forma segura, headers sensiveis sao redigidos e inconsistencias de actor/company sao rejeitadas.

## Erros

Erros normalizados:

- `AUTH_INVALID_TOKEN`
- `AUTH_MALFORMED_HEADER`
- `AUTH_TOKEN_EXPIRED`
- `AUTH_REQUIRED`
- `AUTH_PERMISSION_DENIED`
- `AUTH_USER_NOT_FOUND`
- `AUTH_USER_INACTIVE`
- `AUTH_USER_BLOCKED`
- `SESSION_EXPIRED`
- `SESSION_REVOKED`

O erro nao retorna token bruto, secret, payload sensivel ou claims completas.

## Rotas Publicas

Continuam publicas sem token:

- `/api/health`
- `/api/live`
- `/api/ready`
- `/api/version`

## Fluxo

```text
Authorization Bearer
JoseJwtAuthAdapter
AuthClaims
UsersService.validateUserActive
UserContext
SessionsService.validateSession quando sessionId existir
MembershipService.resolveMembership
MembershipContext
DefaultAuthContextProvider(requireMembership=true)
AuthenticatedActor
request.actor
guards/RBAC
```

O JWT nao e autoridade final de usuario, tenant, company, role ou sessao. O subject do JWT precisa resolver para usuario ativo antes de consultar membership. Quando `sessionId` existe nas claims, a sessao precisa existir, estar ativa, nao expirada e pertencer ao mesmo usuario/tenant do token. A role efetiva e limitada pelo membership e as companies do JWT precisam estar dentro de `membershipContext.allowedCompanyIds`.

## Futuro

Antes de proteger rotas de negocio:

- definir quais rotas exigem autenticacao
- registrar Protected Route Policy por rota
- adicionar guards por modulo
- montar Request Security Context antes de auditoria
- propagar actor para audit logs
- mapear erros para observabilidade
- validar tokens reais do provedor oficial
- conectar MembershipService ao banco oficial antes de producao
- conectar UsersService ao banco oficial antes de producao
- exigir `sessionId` em todos os access tokens antes de habilitar producao
