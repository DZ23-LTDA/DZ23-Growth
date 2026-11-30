# DZ23 JWT Auth Adapter

## Objetivo

O JWT Auth Adapter valida tokens JWT assinados e transforma payload confiavel em `AuthClaims`, antes do `AuthContextProvider`.

Este bloco nao cria login, refresh token, endpoint publico, banco real ou integracao com provedor externo.

## Biblioteca

Usa `jose` por ser uma biblioteca moderna, mantida e focada em JOSE/JWT com APIs explicitas para:

- assinatura/verificacao
- issuer
- audience
- algoritmos permitidos
- `exp`
- `iat`
- `nbf`

## Configuracao

Variaveis oficiais:

- `JWT_SECRET`
- `JWT_ISSUER`
- `JWT_AUDIENCE`
- `JWT_ALLOWED_ALGORITHMS`
- `JWT_CLOCK_TOLERANCE_SECONDS`

`JWT_SECRET` deve ser secret real somente no cofre/ambiente seguro. Os arquivos `.env*.example` usam placeholders ou valores publicos nao sensiveis.

## Contratos

- `JwtAuthConfig`
- `JwtValidationResult`
- `JwtClaimsPayload`
- `JwtAuthAdapter`
- `JwtAuthErrorCode`

## Fluxo

```text
token
JwtAuthAdapter.validateToken
JwtClaimsPayload
AuthClaims
AuthContextProvider.fromClaims
AuthenticatedActor
RbacPolicyEvaluator
```

No Fastify, o fluxo passa pelo Auth Plugin:

```text
Authorization Bearer
JoseJwtAuthAdapter
DefaultAuthContextProvider
request.authenticated
request.actor
request.authContext
```

## Validacoes

O adapter valida:

- assinatura
- issuer
- audience
- algoritmo permitido
- `exp`
- `iat`
- `nbf` quando existir
- subject/userId
- tenantId
- role
- allowedRoles
- allowedCompanyIds

## Bloqueios

- `alg=none`
- algoritmo fora da allowlist
- token expirado
- issuer invalido
- audience invalida
- tenantId ausente
- role invalida
- allowedRoles ausente
- allowedCompanyIds fora do tenant context
- token com assinatura invalida

Privilege escalation de `platform_owner` e `system` permanece responsabilidade do `AuthContextProvider`, que exige `isPlatformActor=true` ou `isSystemActor=true`.

## Erros

Erros sao normalizados por `JwtAuthErrorCode`.

O adapter nao retorna token bruto, secret, payload bruto sensivel ou stack trace operacional em `JwtValidationResult`.

## Debug

`decodeUnsafe(token)` existe apenas para debug/teste. O resultado dele nunca deve ser usado para autorizacao, autenticacao ou RBAC.

## Futuro

Antes de producao:

- trocar HS256/secret local por estrategia oficial do provedor de auth
- validar JWKS quando houver IdP externo
- checar issuer/audience reais
- definir rotação de chaves
- adicionar session revocation/token blacklist se necessario
