# DZ23 Membership Engine

## Objetivo

O Membership Engine e a camada oficial para determinar pertencimento e papeis de atores dentro de tenants e companies.

Ele responde:

- quem pertence ao tenant
- quem pertence a company
- quais companies o usuario pode acessar
- qual role possui no tenant
- qual role possui em cada company
- se o membership esta ativo

Este bloco nao cria CRUD, endpoint, tabela, migration de negocio ou conexao com banco real.

## Estrutura

```text
api/src/membership/
  context/
  resolver/
  repositories/
  policies/
```

## Tipos

Tipos oficiais:

- `TenantMembership`
- `CompanyMembership`
- `MembershipRole`
- `MembershipStatus`
- `MembershipContext`
- `MembershipValidationResult`
- `MembershipResolutionResult`

Roles oficiais:

- `tenant_owner`
- `tenant_admin`
- `company_owner`
- `company_admin`
- `manager`
- `operator`
- `viewer`
- `system`
- `platform_owner`

Statuses oficiais:

- `active`
- `invited`
- `suspended`
- `disabled`
- `revoked`

Somente `active` libera uso operacional neste bloco.

## Repository Contract

Porta oficial:

```text
MembershipRepository
```

Metodos:

```text
getTenantMembership(input)
getCompanyMembership(input)
listCompanies(input)
listRoles(input)
```

O repository e somente contrato. A implementacao persistente fica para bloco futuro.

## Policy

`MembershipPolicy` valida:

- actor obrigatorio
- tenant obrigatorio
- tenant membership existente
- company membership existente quando company for solicitada
- company pertence ao tenant
- actor pertence ao membership retornado
- role oficial
- status oficial e ativo
- company solicitada esta na lista permitida

Nenhuma policy deve aceitar membership vindo de payload bruto como autoridade. O repository futuro deve resolver dados a partir do banco oficial.

## Resolver

`MembershipResolver` orquestra:

```text
actorId + tenantId + companyId opcional
MembershipRepository
MembershipPolicy
MembershipContext
```

Fluxo:

1. Busca tenant membership.
2. Valida tenant membership.
3. Lista companies acessiveis.
4. Lista roles do ator no tenant.
5. Se `companyId` for informado, busca e valida company membership.
6. Retorna `MembershipContext` normalizado.

## Seguranca

Regras estruturais:

- actor sem membership nao passa.
- company fora do tenant nao passa.
- role invalida nao passa.
- status diferente de `active` nao passa.
- companyId solicitado precisa existir no membership do ator.
- `platform_owner` e `system` sao roles conhecidas, mas nao ganham bypass persistente automatico neste bloco.

## Uso Futuro

Consumidores planejados:

- JWT/Auth Context
- RBAC
- Tenant Engine
- Users
- Companies
- Storage
- Sofia
- Audit

O proximo passo natural e integrar `MembershipContext` ao `AuthContextProvider` e ao `TenantResolver`, ainda sem CRUD publico.

## Auth/Tenant/RBAC Integration

O Bloco 50 integra `MembershipContext` estruturalmente em:

- `DefaultAuthContextProvider`
- `TenantResolver`
- `RbacPolicyEvaluator`

Regras:

- claims JWT continuam sendo validadas, mas nao podem conceder autoridade acima do membership.
- quando `MembershipContext` existir, `toAuthenticatedActor()` usa tenant, companies e role efetiva do membership.
- `buildAuthenticatedActorFromMembership()` valida actor e tenant antes de criar `AuthenticatedActor`.
- `TenantResolver.resolveFromAuthenticatedActor()` pode receber `membershipContext` e usa `allowedCompanyIds` do membership.
- RBAC valida tenant/company contra membership antes de decidir permissao.
- `platform_owner` e `system` so mantem autoridade especial quando o membership tambem declarar essas roles.

Sem `MembershipContext`, o comportamento legado estrutural permanece para testes e blocos anteriores. Rotas futuras podem exigir membership usando `requireMembership`.

## Persistence

O Bloco 51 adiciona persistencia estrutural com Drizzle, sem conectar banco real e sem CRUD publico.

Schemas tecnicos:

- `tenants`
- `companies`
- `tenant_memberships`
- `company_memberships`

Repository persistente:

```text
DrizzleMembershipRepository
DrizzleMembershipPersistenceClient
```

O repository e tenant-aware por construcao: recebe `TenantContext` no construtor e valida todas as consultas antes de chamar o persistence client.

Regras:

- nao buscar membership sem `TenantContext`.
- nao consultar tenant diferente do contexto.
- nao listar company fora de `allowedCompanyIds`.
- company precisa pertencer ao tenant consultado.
- erros de persistencia viram `MEMBERSHIP_UNAVAILABLE`.
- erros nao serializam user id, secrets ou detalhes brutos do banco.

Migration tecnica:

```text
20260701230000_membership_core.sql
```

Sem seed e sem dados.

## Service And Factory

O Bloco 52 adiciona:

```text
MembershipRepositoryFactory
MembershipService
InMemoryMembershipRepository
```

Comportamento da factory:

- database `connected`: usa `DrizzleMembershipRepository`.
- database `disconnected` em `development`/`test`: usa `InMemoryMembershipRepository`.
- database `disconnected` em `production`: retorna repository indisponivel e erro `MEMBERSHIP_UNAVAILABLE`.

`MembershipService` encapsula:

- `getTenantMembership(tenantContext, input)`
- `getCompanyMembership(tenantContext, input)`
- `listCompanies(tenantContext, input)`
- `listRoles(tenantContext, input)`
- `resolveMembership(tenantContext, input)`
- `health()`
- `shutdown()`

Readiness:

```text
GET /api/ready -> membership.status
GET /api/ready -> membership.repository
GET /api/ready -> membership.databaseStatus
GET /api/ready -> membership.error quando aplicavel
```

O fallback in-memory e permitido somente para desenvolvimento/testes e nao cria dados reais.

## Runtime Auth Integration

O Bloco 53 conecta o `MembershipService` ao Fastify Auth Plugin.

Fluxo:

```text
Authorization Bearer
JwtAuthAdapter
AuthClaims
TenantContext estrutural dos claims validados
MembershipService.resolveMembership
AuthContextProvider com MembershipContext
AuthenticatedActor
```

Regras:

- JWT valido sem membership nao autentica rotas protegidas.
- `request.membershipContext` e decorado quando o membership e resolvido.
- tenant/company usados pelo `RequestSecurityContext` preferem `MembershipContext`.
- role efetiva nunca sobe acima do membership.
- production nao pode depender de fallback in-memory silencioso.
- company claims precisam estar dentro das companies resolvidas pelo membership.

## Limites Do Bloco

- Sem banco real.
- Sem migrations de negocio.
- Sem endpoint HTTP.
- Sem CRUD.
- Sem alteracao no frontend.
- Sem acesso a servidor.
