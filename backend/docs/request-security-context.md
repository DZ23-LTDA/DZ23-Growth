# DZ23 Request Security Context

## Objetivo

O Request Security Context padroniza a extracao segura de dados do request para auditoria futura.

Este bloco nao integra todos os use cases ainda. Ele cria helpers e contratos para Storage Audit, AI Memory Audit e Sofia Forget Audit consumirem contexto seguro em blocos futuros.

## Estrutura

- `api/src/security/request-context`

## Tipos

- `RequestSecurityContext`
- `RequestActorContext`
- `RequestTenantContext`
- `RequestClientContext`
- `RequestContextValidationResult`
- `AuditRequestContext`

## Helper Principal

```text
buildRequestSecurityContext(request)
```

Extrai:

- `requestId`
- `actorId`
- `actorRole`
- `tenantId`
- `companyId`
- `allowedCompanyIds`
- `authenticated`
- `ip`
- `userAgent`
- `routeMethod`
- `routePath`

Quando `request.membershipContext` existir, ele e a fonte preferencial para `tenantId`, `companyId` e `allowedCompanyIds`. `authContext` e `actor` ficam como fallback estrutural para requests sem membership resolvido.

## Seguranca

O helper nao confia em:

- `tenantId` vindo de header
- `companyId` vindo de header
- headers de auth/client como fonte de tenant

Bloqueios:

- ator inconsistente com `authContext`
- membership inconsistente com `actor` ou `authContext`
- `companyId` fora de `allowedCompanyIds`
- user-agent enorme e nao sanitizado
- IP invalido quando detectavel

## Redaction

Headers sensiveis sao redigidos:

- `authorization`
- `cookie`
- `set-cookie`
- `api-key`
- `x-api-key`
- `token`
- `password`

## Audit Context

```text
toAuditContext(context)
```

Retorna somente campos seguros:

- request id
- authenticated
- actor id/role
- tenant/company
- ip
- user-agent
- route method/path

Nao retorna headers completos, authorization, cookie, token, payload JWT ou secrets.

Quando a composition layer resolve `TenantContext`, o `AuditRequestContext` pode carregar uma referencia segura:

```text
tenantContext:
  tenantId
  companyId
  scope
  source
```

Essa referencia nao inclui actor completo, policies, headers, service token, JWT, cookies ou payload bruto.

## Erros

Erros normalizados:

- `REQUEST_CONTEXT_ACTOR_INCONSISTENT`
- `REQUEST_CONTEXT_COMPANY_FORBIDDEN`
- `REQUEST_CONTEXT_IP_INVALID`

## Integracao com Auditoria

`AuditRequestContext` agora pode ser passado opcionalmente para os use cases internos de:

- Storage Audit
- AI Memory Audit
- Sofia Forget Audit

Campos seguros propagados:

- `requestId`
- `actorId`
- `actorRole`
- `tenantId`
- `companyId`
- `ip`
- `userAgent`

Os contratos nao propagam headers completos. `authorization`, `cookie`, `token`, API keys, payload JWT e valores sensiveis continuam fora dos eventos de auditoria.

Quando `AuditRequestContext` nao e informado, os use cases mantem o comportamento anterior.

## Composition

A camada `api/src/composition` cria factories request-scoped para futuros endpoints internos:

- `createAuditContextFromRequest(request)`
- `createTenantContextFromRequest(request)`
- `createInternalUploadUseCaseForRequest(request, dependencies)`
- `createIndexMemoryUseCaseForRequest(request, dependencies)`
- `createSearchMemoryUseCaseForRequest(request, dependencies)`
- `createSofiaForgetUseCaseForRequest(request, dependencies)`

`createAuditContextFromRequest()` sempre passa por:

```text
buildRequestSecurityContext(request)
toAuditContext(context)
```

Assim, tenant/company nunca sao extraidos de headers nao confiaveis. Se `companyId` estiver fora de `allowedCompanyIds`, a composicao falha antes do use case ser executado.

No Bloco 45, as factories tambem passam por:

```text
createTenantContextFromRequest(request)
applyTenantContextToInput(tenantContext, input)
```

Com isso, `tenantId` recebido em payload deixa de ser autoridade. Ele e validado contra o `TenantContext` e rejeitado se apontar para outro tenant.

As factories aceitam use cases mockados ou dependencias reais, mantendo os testes isolados e sem conexao com banco, MinIO ou Qdrant.

## Persistencia

As persistencias existentes reaproveitam colunas ja criadas:

- `request_id` recebe `requestId`
- `user_id` recebe `actorId` ou usuario equivalente do fluxo

Campos como `actorRole`, `ip` e `userAgent` ficam preservados nos eventos in-memory/sanitizados, mas nao ganharam coluna nova neste bloco. Criar migration para esses campos deve ser uma decisao futura, quando houver requisito operacional de consulta persistente por role/IP/user-agent.

## Futuro

Proximos usos:

- logs de seguranca com redaction padronizado
- avaliar migration para `actor_role`, `ip` e `user_agent` se auditoria persistente exigir esses filtros
