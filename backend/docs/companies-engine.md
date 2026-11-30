# DZ23 Companies Engine

## Objetivo

O Companies Engine e a camada oficial para resolver e validar empresas dentro de um tenant.

Este bloco nao cria CRUD, endpoint publico, tela, migration de negocio ou conexao com banco real.

## Estrutura

```text
api/src/companies/
  context/
  repositories/
  policies/
  services/
  use-cases/
```

## Tipos

Tipos principais:

- `Company`
- `CompanyStatus`
- `CompanyType`
- `CompanyContext`
- `CompanyRepository`
- `CompanyValidationResult`

Statuses:

- `active`
- `inactive`
- `suspended`
- `archived`

Somente `active` pode ser usado como contexto ativo ou escrita.

## Repository

Contrato oficial:

```text
CompanyRepository
```

Metodos:

```text
getCompanyById(tenantContext, input)
getCompanyBySlug(tenantContext, input)
listCompaniesForTenant(tenantContext, tenantId)
```

Implementacoes atuais:

```text
InMemoryCompanyRepository
DrizzleCompanyRepository
```

Ambas sao tenant-aware e usam `assertTenantScopedQuery()` para impedir cross-tenant.

`DrizzleCompanyRepository` usa as tabelas existentes do schema tecnico de membership:

```text
companies
```

Como a tabela atual nao possui coluna `type`, o adapter persistente usa um dos tipos da v1 de `CompanyType` (`services`, `commerce`, `services_and_commerce` ou `internal`).

## Service

`CompaniesService` encapsula:

```text
getCompanyById(tenantContext, companyId)
getCompanyBySlug(tenantContext, slug)
listCompaniesForTenant(tenantContext)
validateCompanyAccess(tenantContext, input)
```

`validateCompanyAccess()` pode receber `MembershipContext` ja resolvido ou resolver membership via `MembershipService` quando `actorId` for informado.

## Factory e Lifecycle

`CompanyRepositoryFactory` integra Companies ao `DatabaseService`:

- database `connected`: usa `DrizzleCompanyRepository`.
- database `disconnected` em `development`/`test`: usa `InMemoryCompanyRepository`.
- database `disconnected` em `production`: retorna `COMPANIES_UNAVAILABLE` e nao faz fallback silencioso.

`CompaniesService` expoe:

```text
health()
shutdown()
```

Readiness:

```text
GET /api/ready -> companies.status
GET /api/ready -> companies.repository
GET /api/ready -> companies.databaseStatus
GET /api/ready -> companies.error quando aplicavel
```

## Policy

`CompanyPolicy` valida:

- company existe
- company pertence ao tenant
- membership e obrigatorio
- membership pertence ao mesmo tenant
- membership permite a company
- company inativa nao vira contexto ativo
- `viewer` pode leitura, mas nao escrita/contexto ativo
- `platform_owner` nao acessa company sem tenant explicito
- `system` exige `systemOperation=true` e policy com `allowSystemOperation=true`

## Use Case

`ValidateCompanyAccessUseCase` apenas encapsula o service para futuros endpoints internos.

Ele nao cria CRUD e nao executa mutacao.

## Integracao

O Companies Engine foi criado para ser consumido por:

- Auth/Membership runtime
- Tenant Engine
- RBAC
- futuros Users/Companies endpoints internos
- auditoria de contexto de company

## Internal Protected Endpoint

O endpoint interno estrutural de contexto de company e:

```text
GET /api/internal/companies/:companyId/context
```

Ele so e registrado em `test`/`development` com `INTERNAL_ROUTES_ENABLED=true`.

Exige:

- network policy valida
- `X-Internal-Service-Token` valido
- `Authorization: Bearer` valido
- `MembershipContext` resolvido
- `TenantContext` resolvido
- permissao RBAC `company:read`
- `companyId` compativel com tenant e membership

O handler chama `CompaniesService.validateCompanyAccess()` e retorna somente contexto seguro:

- tenant id
- company id
- dados publicos da company
- actor id e role efetiva

Nao retorna tokens, headers, membership bruto ou secrets.

## Segurança

Regras obrigatorias:

- nenhum acesso sem `TenantContext`
- nenhum acesso cross-tenant
- `companyId` nao e autoridade por si so
- usuario sem membership nao acessa company
- roles especiais nao ganham bypass automatico
- system operation sempre precisa de flag explicita

## Futuro

Antes de CRUD publico:

- adicionar auditoria de company context
- definir lifecycle de companies e regras de status
- decidir se `Company.type` deve virar coluna persistente
