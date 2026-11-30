# DZ23 Sofia Memory Engine

## Meta WhatsApp Cloud API

A entrada oficial do WhatsApp Cloud API fica documentada em `backend/docs/meta-whatsapp-cloud-api.md`.

O callback publico e:

```text
https://api.dz23.com.br/api/webhooks/meta/whatsapp
```

Eventos recebidos sao auditados e aceitos para o pipeline `Meta/Evolution -> DZ23 API -> SofiaChannelGateway -> Sofia Enterprise Native`, sem registrar tokens, headers brutos ou payload sensivel em logs.

## Tenant Integration

Sofia Forget passa a receber `TenantContext` pela composition layer.

Factory:

```text
createSofiaForgetUseCaseForRequest(request, dependencies)
```

O request-scoped use case injeta:

- `tenantContext`
- `auditContext`

O forget continua sem delete fisico real. A camada apenas garante isolamento estrutural antes de qualquer operacao futura.

Regras:

- tenant resolvido pelo request e autoridade.
- tenant divergente no payload e bloqueado.
- company divergente ou fora do contexto e bloqueada.
- service interno nao pode trocar tenant via payload.
- `platform_owner` nao ganha cross-tenant automatico.
- audit nao grava headers, tokens, secrets, query bruta ou payload completo.

## Tenant-Aware Sofia Audit And Idempotency

Sofia Forget Audit e Idempotency agora recebem `TenantContext`:

```text
audit.record(tenantContext, event)
audit.listByTenant(tenantContext, tenantId)
audit.listByTarget(tenantContext, targetType, targetId)
audit.listByStatus(tenantContext, status)
idempotency.get(tenantContext, scope)
idempotency.save(tenantContext, record)
idempotency.exists(tenantContext, scope)
idempotency.deleteExpired(tenantContext, now)
```

O tenant do request/escopo precisa bater com o `TenantContext`. Delete fisico continua bloqueado.

## Runtime Tenant Enforcement

`SofiaMemoryEngine` e `SofiaContextBuilder` aceitam `tenantContext` e o repassam aos use cases de AI Memory. O engine valida divergencia antes de chamar index/search.

Regras:

- `remember` indexa no tenant resolvido pelo `TenantContext`.
- `search` busca na collection do tenant resolvido pelo `TenantContext`.
- `forget` agenda somente quando o request bate com o `TenantContext`.
- `companyId` para escopos company/customer/conversation/document precisa existir e bater com o contexto.
- `tenantId` solto fica como fallback legado/internal-only.

Delete fisico permanece bloqueado. Nenhum Qdrant real, banco real ou endpoint publico e acionado por esta camada.
