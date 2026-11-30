# DZ23 Auth Context Provider

## Objetivo

O Auth Context Provider transforma claims autenticadas futuras em `AuthenticatedActor` compativel com o RBAC da DZ23.

Este bloco nao valida JWT real, nao cria login, nao cria endpoint publico e nao conecta banco real. Ele cria contratos, validacao estrutural de claims e protecoes contra privilege escalation.

## Estrutura

Arquivos principais:

- `api/src/security/auth-context`
- `api/src/security/claims`

## Tipos

- `AuthClaims`
- `AuthContext`
- `AuthContextProvider`
- `AuthContextValidationResult`
- `TenantClaim`
- `CompanyClaim`
- `RoleClaim`

## Claims Obrigatorias

`AuthClaims` exige:

- `userId`
- `tenantId`
- `role`
- `allowedRoles`
- `allowedCompanyIds`
- `issuedAt`
- `expiresAt`

Flags especiais:

- `isPlatformActor`
- `isSystemActor`

## Validacoes

`DefaultAuthContextProvider.validateClaims()` bloqueia:

- `userId` vazio
- `tenantId` vazio
- role invalida
- `expiresAt` vencido
- `issuedAt` no futuro
- `allowedCompanyIds` fora do tenant context
- `platform_owner` sem `isPlatformActor=true`
- `system` sem `isSystemActor=true`
- role fora de `allowedRoles`

## Privilege Escalation

Protecoes:

- `role` precisa estar em `allowedRoles`.
- `platform_owner` exige claim explicita de plataforma.
- `system` exige claim explicita de sistema.
- roles tenant-scoped exigem `tenantId` valido.
- company claims precisam declarar o mesmo `tenantId`.

## Integracao RBAC

Fluxo:

```text
JWT validado
JwtAuthAdapter
AuthClaims
UsersService.validateUserActive
validateClaims
AuthContext
toAuthenticatedActor
RbacPolicyEvaluator
```

`toAuthenticatedActor()` preserva:

- `actorId`
- `role`
- `tenantId`
- `companyIds`
- primeira company como `companyId` padrao estrutural

## Membership Context

`DefaultAuthContextProvider` aceita `MembershipContext` opcional.

Quando informado:

- `tenantId` do claim precisa bater com o membership.
- `userId` do claim precisa bater com o actor do membership.
- `allowedCompanyIds` do claim precisam estar dentro das companies do membership.
- role efetiva e reduzida quando o JWT tenta escalar acima do membership.
- `buildAuthenticatedActorFromMembership()` cria o ator autenticado a partir do membership.
- `requireMembership=true` nega claims sem membership.

`platform_owner` e `system` continuam exigindo flags explicitas nos claims, mas isso sozinho nao cria bypass: o membership tambem precisa sustentar a autoridade especial.

## Runtime Auth Plugin

No runtime Fastify, o fluxo oficial e:

```text
Authorization Bearer
JwtAuthAdapter
AuthClaims
UsersService.validateUserActive
MembershipService.resolveMembership
DefaultAuthContextProvider(requireMembership=true)
AuthenticatedActor
```

JWT valido sem usuario ativo retorna erro de autenticacao antes de resolver membership. JWT valido sem membership resolvido nao cria `AuthenticatedActor`. Isso permite que rotas publicas continuem respondendo, mas faz `requireAuthentication()` e `requirePermission()` negarem a request protegida.

O provider tambem impede:

- usuario inexistente/suspenso/bloqueado de virar ator autenticado no runtime
- role do JWT acima do membership
- tenant divergente entre claims e membership
- company claims fora das companies do membership
- `platform_owner`/`system` sem membership especial correspondente

## Erros

`AuthContextValidationError` expoe somente:

- `name`
- `code`
- `message`

Ele nao serializa claims, tokens, company ids, tenant ids ou qualquer payload sensivel.

## Futuro

Antes de endpoint publico:

- ligar provider a JWT/session real
- validar assinatura e issuer/audience
- mapear claims de auth real para `AuthClaims`
- rejeitar claims vindas diretamente do cliente
- adicionar testes de replay, session revocation e token downgrade
