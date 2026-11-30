# DZ23 Tenant Engine

## Objetivo

O Tenant Engine e a camada oficial de isolamento multiempresa do DZ23.

Nenhum modulo futuro deve acessar banco, storage, Redis, Qdrant, auditoria ou workflows sem um `TenantContext` resolvido e validado.

## Estrutura

```text
api/src/tenant/
  context/
  resolver/
  guards/
  repositories/
  policies/
  cache/
  events/
```

## Tipos Principais

- `TenantContext`
- `TenantIdentity`
- `TenantScope`
- `TenantResolutionResult`
- `TenantIsolationPolicy`
- `TenantValidationResult`
- `TenantContextSource`

## Fluxo

```text
fonte confiavel
TenantResolver
TenantPolicy
TenantContext
TenantGuard
modulo consumidor
```

Fontes confiaveis:

- `AuthenticatedActor`
- `RequestSecurityContext`
- `InternalServiceIdentity`
- operacao de sistema explicitamente marcada

Tenant nunca deve ser aceito diretamente de header ou payload cru do cliente.

## Tenant Resolver

Metodos:

- `resolveFromAuthenticatedActor(actor, options)`
- `resolveFromInternalService(input)`
- `resolveFromRequestContext(context)`
- `resolveSystemContext(input)`

Responsabilidades:

- resolver tenant
- resolver company
- resolver actor
- resolver request
- resolver service interno
- resolver system operation

## Tenant Policy

Regras:

- nenhum acesso cross-tenant
- company sempre precisa pertencer ao tenant permitido
- actor sempre precisa pertencer ao tenant
- internal service nao pode trocar tenant quando `boundTenantId` existir
- system operation exige flag explicita
- `platform_owner` nao recebe acesso cross-tenant automatico

## Tenant Guard

Guards estruturais:

- `requireTenant(context)`
- `requireCompany(context)`
- `assertTenantAccess(context, tenantId)`
- `assertCompanyAccess(context, companyId)`
- `assertSystemOperation(context)`

## Cache

Contrato:

```text
TenantCache.get(key)
TenantCache.set(key, value, ttlSeconds)
TenantCache.invalidate(key)
```

Implementacao atual:

- `InMemoryTenantCache`

Nao usa Redis real neste bloco.

## Events

Eventos estruturais:

- `tenant_resolved`
- `tenant_validation_failed`
- `tenant_context_created`
- `tenant_context_invalidated`

Implementacao atual:

- `InMemoryTenantEventPublisher`

Eventos nao carregam headers, tokens, authorization, cookies ou payload bruto.

## Repository

Contrato:

- `findTenantById(tenantId)`
- `findCompanyById(tenantId, companyId)`
- `companyBelongsToTenant(tenantId, companyId)`

Sem banco real, sem tabela tenant e sem migration neste bloco.

## Tenant-Aware Database Contracts

O Database Core agora possui contratos para repositories futuros consumirem `TenantContext` de forma obrigatoria.

Componentes:

- `TenantAwareRepository`
- `TenantRepositoryContext`
- `TenantScopedQuery`
- `TenantScopedMutation`
- `TenantQueryGuard`
- `TenantMutationGuard`
- `TenantAwareBaseRepository`

Todo repository futuro deve chamar:

```text
assertTenantScopedQuery(context, query)
assertTenantScopedMutation(context, mutation)
```

antes de executar qualquer query ou mutation.

O contrato bloqueia:

- query sem `TenantContext`
- query sem `tenantId` scoped
- mutation sem `TenantContext`
- mutation company-scoped sem `companyId`
- company fora do tenant
- system operation sem flag explicita
- `platform_owner` tentando acessar outro tenant sem contexto especifico
- cross-tenant em geral

## Tenant-Aware Audit Repositories

Os repositories tecnicos de auditoria agora aceitam `TenantContext`:

- Storage Audit
- AI Memory Audit
- Sofia Forget Audit
- Sofia Forget Idempotency

O uso oficial e:

```text
repository.record(tenantContext, event)
repository.listByTenant(tenantContext, tenantId)
repository.save(tenantContext, record)
repository.get(tenantContext, scope)
```

O Tenant Engine bloqueia consulta ou escrita quando o tenant do payload/escopo nao bate com o `TenantContext`.

Compatibilidade de test/dev existe apenas para chamadas legadas ja cobertas pela suite, mas novos repositories e novos use cases devem sempre passar `TenantContext` explicitamente.

## Uso Futuro

Consumidores planejados:

- Storage
- Redis
- Qdrant
- Sofia
- Database
- Auditoria
- RBAC
- Users
- Companies
- Notifications

Cada modulo deve receber `TenantContext` validado antes de executar leitura, escrita, cache, busca vetorial ou auditoria.

## Integration Layer

O Bloco 45 integra o Tenant Engine na camada `api/src/composition`.

Helper oficial:

```text
createTenantContextFromRequest(request)
```

Fluxo:

```text
FastifyRequest
buildRequestSecurityContext
TenantResolver.resolveFromRequestContext
TenantPolicy.validate
TenantContext
factory request-scoped
use case interno
```

Factories integradas:

- `createInternalUploadUseCaseForRequest`
- `createIndexMemoryUseCaseForRequest`
- `createSearchMemoryUseCaseForRequest`
- `createSofiaForgetUseCaseForRequest`

As factories injetam:

- `tenantContext`
- `auditContext` com referencia segura ao tenant

O input pode manter `tenantId`/`companyId` por compatibilidade estrutural, mas eles deixam de ser autoridade. Quando `TenantContext` existir, o tenant resolvido pelo request prevalece e qualquer divergencia e bloqueada antes do use case real.

Regras da integration layer:

- tenant nao vem de header direto
- tenant nao vem de payload cru como fonte confiavel
- company precisa ser a company resolvida ou estar em `allowedCompanyIds`
- service interno sem tenant confiavel e bloqueado
- `platform_owner` nao cruza tenant automaticamente
- audit nao recebe headers completos nem secrets

## Riscos

- Ainda nao ha repository persistente de tenant/company.
- Modulos internos agora recebem `TenantContext` pela composition layer, mas ainda falta tornar o contrato obrigatorio em todos os futuros repositories/adapters.
- Regras de membership real ficam para blocos futuros com banco e schema oficiais.

## Runtime Enforcement

O Bloco 48 torna `TenantContext` a autoridade unica em runtime para Storage, AI Memory e Sofia.

Guards oficiais:

```text
assertTenantContextPresent(context)
assertCompanyWithinTenantContext(context, companyId)
assertTenantContextMatchesInput(context, input)
tenantRuntimeScope(context)
```

Regra:

- `tenantId` solto no input existe apenas como compatibilidade legado/internal-only.
- quando `tenantContext` existir, o tenant efetivo vem sempre de `tenantContext.identity.tenantId`.
- quando `tenantContext.identity.companyId` existir, a company efetiva vem dele.
- divergencia entre input e `TenantContext` falha antes de Storage, Qdrant, Sofia Forget, auditoria ou idempotencia.
- `platform_owner` continua sem cross-tenant automatico.

Fluxos cobertos:

- `InternalUploadUseCase`
- `IndexMemoryDocumentUseCase`
- `SearchMemoryUseCase`
- `RequestSofiaForgetUseCase`
- `SofiaMemoryEngine`
- `SofiaContextBuilder`

Os fallbacks que criam `TenantContext` a partir de `tenantId`/`companyId` sao mantidos apenas para compatibilidade da suite e chamadas internas antigas. Novos fluxos devem resolver `TenantContext` na composition layer.

## Membership Context Integration

`TenantResolver.resolveFromAuthenticatedActor()` aceita `membershipContext` opcional.

Quando informado:

- membership actor precisa bater com o ator autenticado.
- membership tenant precisa bater com o tenant do ator.
- company solicitada precisa existir em `membershipContext.allowedCompanyIds`.
- `TenantContext.policy.allowedCompanyIds` passa a vir do membership.
- `platform_owner` nao recebe cross-tenant automatico sem membership especial.

Esta integracao ainda e estrutural: nao ha repository persistente, endpoint, CRUD ou banco real neste bloco.

## Membership Persistence Boundary

`DrizzleMembershipRepository` aplica os guards tenant-aware antes de qualquer consulta:

- tenant consultado precisa bater com `TenantContext.identity.tenantId`.
- company consultada precisa estar em `TenantContext.policy.allowedCompanyIds`.
- company-scoped context nao pode listar outra company.
- falha de banco e normalizada como `MEMBERSHIP_UNAVAILABLE`.

O Tenant Engine continua sendo a autoridade de isolamento em runtime. O Membership Repository fornece pertencimento persistivel para alimentar Auth, RBAC e TenantResolver em blocos futuros.

## Membership Service Boundary

`MembershipService` exige `TenantContext` em todos os metodos operacionais.

Isso preserva a regra:

- membership nao consulta tenant solto sem contexto.
- fallback in-memory tambem aplica guards tenant-aware.
- production nao pode usar fallback silencioso.
- readiness reporta membership sem expor dados de ator, tenant ou company.

## Companies Boundary

O Companies Engine consome `TenantContext` em todos os metodos operacionais:

```text
getCompanyById(tenantContext, companyId)
getCompanyBySlug(tenantContext, slug)
listCompaniesForTenant(tenantContext)
validateCompanyAccess(tenantContext, input)
```

Regras:

- company consultada precisa pertencer ao tenant do contexto.
- company scoped context nao pode acessar outra company.
- `allowedCompanyIds` limita as consultas quando presente.
- `platform_owner` nao ganha acesso sem tenant explicito.
- system operation exige flag explicita tambem na query tenant-aware.
- production nao pode usar fallback in-memory silencioso.

`CompanyRepositoryFactory` escolhe Drizzle, in-memory ou unavailable conforme estado do `DatabaseService` e ambiente.
