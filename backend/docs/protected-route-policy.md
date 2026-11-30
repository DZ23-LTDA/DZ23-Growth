# DZ23 Protected Route Policy

## Objetivo

A Protected Route Policy define, de forma declarativa, como rotas futuras devem exigir autenticacao e permissoes.

Este bloco nao cria CRUD, login, refresh token, endpoint publico de negocio ou integracao com banco real.

## Estrutura

- `api/src/security/routes`
- `api/src/plugins/route-policy.ts`

## Tipos

- `ProtectedRoutePolicy`
- `RouteAuthMode`
- `RoutePermissionRequirement`
- `RoutePolicyRegistry`
- `RoutePolicyMatchResult`

## Modos

- `public`: nao exige autenticacao.
- `optional`: permite anonymous ou authenticated.
- `authenticated`: exige `request.actor`.
- `permission`: exige `request.actor` e permissao RBAC.

## Registry

`InMemoryRoutePolicyRegistry` implementa:

- `register(policy)`
- `match(method, path)`
- `list()`

O matcher suporta path params estruturais:

```text
/api/tenants/:tenantId/companies/:companyId
```

## Default Deny

Rotas sem policy explicita devem ser negadas por padrao quando uma rota futura optar por aplicar `applyRoutePolicy`.

As rotas de sistema existentes sao registradas como publicas:

- `GET /api/health`
- `GET /api/live`
- `GET /api/ready`
- `GET /api/version`

## Guards Integration

`applyRoutePolicy(request, policy, params)` usa:

- `optionalAuthentication`
- `requireAuthentication`
- `requirePermission`

Depois da policy, rotas futuras podem montar `RequestSecurityContext` para auditoria segura do actor, tenant, company, IP e user-agent.

## Contratos Futuros

Contratos estruturais foram definidos, mas nao registrados como rotas:

- storage upload interno
- Sofia memory
- Sofia forget
- admin/platform

Esses contratos documentam a intencao de seguranca sem criar endpoints de negocio.

## Internal Route Contracts

O bloco de contratos internos fica em:

```text
api/src/routes/internal/
```

Contratos criados, ainda nao registrados em `app.ts`:

- `POST /api/internal/storage/upload`
- `POST /api/internal/ai-memory/index`
- `POST /api/internal/ai-memory/search`
- `GET /api/internal/companies/:companyId/context`
- `GET /api/internal/users/me/context`
- `POST /api/internal/sofia/forget`

Policies:

- storage upload: `storage:upload`
- AI memory index: `ai:memory:index`
- AI memory search: `ai:memory:read`
- Companies context: `company:read`
- Users me context: `user:read:self`
- Sofia forget: permissao resolvida por escopo via `permissionForForgetScope(scope)`

Schemas Zod validam payload antes do handler chamar os use cases. O schema de upload usa `objectBodyRef` e nao aceita `buffer` bruto em JSON.

Handlers estruturais:

- aplicam `ProtectedRoutePolicy`
- usam factories request-scoped de `api/src/composition`
- retornam envelope padrao `successResponse`
- permanecem nao registrados publicamente por padrao

## Internal Routes Test Registration

O plugin `api/src/plugins/internal-routes.ts` pode registrar os contratos internos apenas quando:

- `INTERNAL_ROUTES_ENABLED=true`
- `NODE_ENV` esta em `INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS`
- `NODE_ENV` nao e `production`

Mesmo com flag true, producao nunca registra rotas internas.

`POST /api/internal/ai-memory/search` e o primeiro contrato exercitado como endpoint interno protegido real em test/dev. A policy usa o tenant/company resolvido no request/membership para RBAC, e o payload continua sendo validado depois pela composition layer contra `TenantContext`.

`GET /api/internal/companies/:companyId/context` usa path param estrutural como contexto de permissao, mas o `TenantContext` e `MembershipContext` continuam sendo a autoridade de tenant/company. Company fora do membership ou tenant e negada antes de retornar contexto.

`GET /api/internal/users/me/context` usa `request.userContext`, `MembershipContext` e `TenantContext` ja resolvidos pelo runtime de auth. A resposta omite e-mail e nao retorna claims brutas.

## Seguranca

`list()` e contratos nao incluem:

- secrets
- tokens
- bearer headers
- payload JWT
- credenciais

## Futuro

Antes de criar endpoints reais:

- registrar policy junto da rota
- aplicar `applyRoutePolicy` no handler/preHandler
- mapear `tenantId` e `companyId` a partir de params confiaveis
- registrar auditoria de actor/permission/result
