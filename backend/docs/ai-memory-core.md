# DZ23 AI Memory Core

## Tenant Integration

AI Memory recebe `TenantContext` pela composition layer antes de indexar ou buscar memoria vetorial.

Factories:

```text
createIndexMemoryUseCaseForRequest(request, dependencies)
createSearchMemoryUseCaseForRequest(request, dependencies)
```

As factories resolvem o tenant a partir de `RequestSecurityContext`, nunca de headers ou payload cru.

Regras:

- index/search usam o `tenantId` resolvido no `TenantContext`.
- tentativa de apontar outro tenant no input e bloqueada.
- `companyId` precisa bater com o contexto ou estar permitido.
- `platform_owner` nao cruza tenant automaticamente.
- audit recebe somente referencia segura ao tenant.
- nenhum Qdrant real e conectado por esta camada.

## Tenant-Aware AI Memory Audit

`AiMemoryAuditRepository` agora recebe `TenantContext` nas operacoes:

```text
record(tenantContext, event)
listByTenant(tenantContext, tenantId)
listByMemoryDocumentId(tenantContext, memoryDocumentId)
listBySourceObjectKey(tenantContext, sourceObjectKey)
```

As listagens por documento ou object key tambem filtram pelo tenant do contexto para evitar vazamento entre empresas.

## Runtime Tenant Enforcement

`IndexMemoryDocumentUseCase` e `SearchMemoryUseCase` agora usam `TenantContext` como fonte de verdade.

Regras runtime:

- collection do Qdrant usa `tenantContext.identity.tenantId`.
- `tenantId` divergente no input e bloqueado antes de embedding, collection ou search.
- `companyId` divergente ou fora de `allowedCompanyIds` e bloqueado.
- auditoria recebe tenant/company efetivos e campos seguros do audit context.
- fallback por `tenantId` solto e legado/internal-only.

Nome de collection continua:

```text
{QDRANT_COLLECTION_PREFIX}_{tenantId}_{module}
```

O `{tenantId}` dessa regra deve vir do `TenantContext`, nao de payload cru.

## Internal Search Endpoint

`POST /api/internal/ai-memory/search` esta disponivel somente em `test`/`development` quando `INTERNAL_ROUTES_ENABLED=true`.

Cadeia obrigatoria:

```text
InternalNetworkPolicy
InternalServiceAuth
JWT Auth Plugin
MembershipService
ProtectedRoutePolicy(ai:memory:read)
TenantContext composition
RequestSecurityContext
AuditRequestContext
SearchMemoryUseCase
```

O endpoint nao conecta Qdrant real por padrao nos testes. Ele aceita adapter/mock/fallback desconectado e preserva a regra de que tenant/company do payload sao apenas contratos a validar contra o contexto confiavel.
