# DZ23 Storage Core

## Tenant Integration

Uploads internos devem receber `TenantContext` pela composition layer.

Factory:

```text
createInternalUploadUseCaseForRequest(request, dependencies)
```

A factory resolve:

- `TenantContext`
- `AuditRequestContext`

Depois injeta ambos em `InternalUploadUseCase`.

`tenantId` e `companyId` no input sao mantidos apenas por compatibilidade estrutural. Quando `tenantContext` estiver presente, o tenant resolvido pelo request e a autoridade.

Regras:

- `tenantId` divergente e bloqueado.
- `companyId` divergente ou fora de `allowedCompanyIds` e bloqueado.
- headers nao sao fonte de tenant.
- audit recebe apenas referencia segura ao tenant.
- nenhum MinIO real e conectado por esta camada.

## Tenant-Aware Storage Audit

`StorageAuditRepository` agora recebe `TenantContext` nas operacoes:

```text
record(tenantContext, event)
listByTenant(tenantContext, tenantId)
listByObjectKey(tenantContext, objectKey)
```

`record` valida `tenantId` e `companyId` do payload antes de persistir. `listByTenant` e `listByObjectKey` nao devem retornar eventos de outro tenant quando chamadas com contexto.

## Runtime Tenant Enforcement

`InternalUploadUseCase` valida `tenantContext` antes de validar arquivo, gerar object key, enviar ao `StorageService` ou registrar auditoria.

Autoridade efetiva:

- `tenantId`: `tenantContext.identity.tenantId`
- `companyId`: `tenantContext.identity.companyId` quando existir, senao o input precisa passar pelos guards

O object key oficial usa sempre o tenant/company efetivos:

```text
tenants/{tenantId}/companies/{companyId}/{module}/{yyyy}/{mm}/{uuid}-{safeFilename}
```

Se o input tentar trocar tenant ou company, o fluxo falha antes de chamar MinIO/S3. O fallback por `tenantId` solto permanece apenas como compatibilidade legado/internal-only.
