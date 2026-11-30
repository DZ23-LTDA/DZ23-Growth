# DZ23 Security RBAC

## Objetivo

O RBAC define a autorizacao estrutural oficial para operacoes sensiveis da plataforma DZ23. Neste bloco ele e usado pela Sofia Forget sem criar endpoint publico, sem conectar banco real e sem executar delete fisico.

## Estrutura

Arquivos principais:

- `api/src/security/rbac`
- `api/src/security/permissions`
- `api/src/security/policies`

## Roles

Roles iniciais:

- `platform_owner`
- `tenant_owner`
- `tenant_admin`
- `manager`
- `operator`
- `viewer`
- `system`

## Permissions

Permissoes oficiais:

- `user:read:self`
- `sofia:memory:read`
- `sofia:memory:index`
- `sofia:forget:memory_document`
- `sofia:forget:customer`
- `sofia:forget:conversation`
- `sofia:forget:company`
- `sofia:forget:tenant`
- `sofia:forget:module`
- `sofia:forget:physical_delete`

## RbacPolicyEvaluator

Metodo:

```text
evaluate(actor, permission, context)
```

Entrada:

- `AuthenticatedActor`
- `Permission`
- `RbacPolicyContext`

Saida:

- `allowed`
- `reasonCode`
- `requiredPermission`
- `actorRole`
- `permissionScope`

## Regras Sofia Forget

- `platform_owner` pode forget logico, mas `physical_delete` continua bloqueado pelo safety gate.
- `tenant_owner` pode forget dentro do proprio tenant.
- `tenant_owner` pode tenant-wide apenas com `explicitAllowTenantWide=true`.
- `tenant_admin` pode forget de company/customer/conversation/module dentro do tenant.
- `tenant_admin` nao pode tenant-wide.
- `manager` pode forget de conversation/customer quando `companyId` e compativel.
- `operator` e `viewer` nao podem forget.
- `system` so pode agir com `systemOperation=true`.
- Nenhum ator nao-system pode operar fora do tenant autorizado.
- Escopo company exige `companyId` compativel quando aplicavel.
- `physical_delete` sempre retorna denied neste bloco.

## Auditoria

Eventos de Sofia Forget registram somente dados seguros:

- actor id via `requestedBy`
- `actorRole`
- `permission`
- `reasonCode`/`code`

Nao registrar:

- secrets
- tokens
- passwords
- payload bruto
- conteudo do titular
- query bruta
- embeddings
- valores sensiveis de metadata

## Producao

Antes de expor endpoints, o RBAC deve receber ator autenticado a partir de auth real/JWT/session e nao de input livre do cliente.

## Auth Context Provider

O bloco de Auth Context cria:

- `AuthClaims`
- `AuthContext`
- `DefaultAuthContextProvider`
- `AuthContextValidationError`

Fluxo oficial:

```text
claims autenticadas
validateClaims
AuthContext
AuthenticatedActor
RbacPolicyEvaluator
```

Protecoes contra privilege escalation:

- `role` precisa existir em `allowedRoles`
- `platform_owner` exige `isPlatformActor=true`
- `system` exige `isSystemActor=true`
- company claims precisam pertencer ao tenant context
- `issuedAt` no futuro e `expiresAt` vencido sao negados

O provider estrutural ainda nao valida JWT real. Esse binding deve ser feito somente quando houver auth/session oficial.

## Fastify Auth Plugin

O plugin estrutural de auth decora todo request com:

- `request.authenticated`
- `request.actor`
- `request.authContext`
- `request.userContext`
- `request.membershipContext`

Guards oficiais:

- `optionalAuthentication(request)`
- `requireAuthentication(request)`
- `requirePermission(request, permission, context)`

Rotas de sistema continuam publicas sem token. Rotas de negocio ainda nao foram protegidas neste bloco.

No runtime atual, o plugin de auth so cria `AuthenticatedActor` quando o JWT valido resolve primeiro `UserContext` ativo via `UsersService` e depois `MembershipContext` via `MembershipService`. Token com usuario inexistente, suspenso ou bloqueado falha antes de consultar membership. Token sem membership permanece sem ator para guards protegidos.

## Membership-Aware RBAC

`RbacPolicyEvaluator` considera `MembershipContext` quando ele estiver no ator ou no contexto RBAC.

Regras adicionais:

- membership actor precisa bater com `actor.id`.
- membership tenant precisa bater com `context.tenantId`.
- `companyId` precisa existir em `membershipContext.allowedCompanyIds`.
- role efetiva e reduzida quando o JWT/actor tentar escalar acima do membership.
- `platform_owner` sem membership `platform_owner` nao ganha cross-tenant automatico.
- `system` sem membership `system` nao ganha operacao system automatica.

`requirePermission()` injeta `request.membershipContext` automaticamente no contexto RBAC quando disponivel. O RBAC ainda nao consulta banco diretamente; a autoridade vem do `MembershipService` resolvido pelo Auth Plugin.
