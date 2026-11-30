# DZ23 Internal Network Policy

## Objetivo

`Internal Network Policy` adiciona uma camada de origem/rede para rotas `/api/internal/*`.

Ela roda antes do service token e antes de JWT/RBAC.

## Configuracao

```text
INTERNAL_ROUTES_ALLOWED_IPS=
INTERNAL_ROUTES_ALLOWED_CIDRS=
INTERNAL_TRUST_PROXY_HEADERS=false
INTERNAL_TRUSTED_PROXY_CIDRS=
```

Regras:

- Por padrao, origem nao allowlisted e bloqueada.
- `test` e `development` permitem localhost por padrao.
- `production` exige allowlist explicita.
- `x-forwarded-for` so e usado quando `INTERNAL_TRUST_PROXY_HEADERS=true` e o proxy remoto esta em `INTERNAL_TRUSTED_PROXY_CIDRS`.
- Headers de IP enviados diretamente por cliente nao sao confiados.

## Estrutura

```text
api/src/security/internal-network/
```

Tipos:

- `InternalNetworkPolicyConfig`
- `InternalNetworkValidationResult`
- `TrustedProxyConfig`
- `InternalNetworkSource`

Policy:

- `validateRequest(request)`
- `extractClientIp(request)`
- `isAllowedIp(ip)`
- `isAllowedCidr(ip)`
- `isTrustedProxy(ip)`

Guard:

```text
requireInternalNetwork(request)
```

## Ordem das Rotas Internas

```text
InternalNetworkPolicy
InternalServiceAuth
JWT/Auth Plugin
ProtectedRoutePolicy/RBAC
Handler
```

JWT sozinho nao acessa rota interna. Service token sozinho nao substitui JWT quando a policy exige ator humano.

## Erros

- `INTERNAL_NETWORK_FORBIDDEN`
- `INTERNAL_NETWORK_INVALID_IP`
- `INTERNAL_NETWORK_UNTRUSTED_PROXY`

Erros nao retornam IP de `x-forwarded-for`, headers completos, token interno, Authorization, cookie ou secrets.

## Produção

Neste bloco, rotas internas ainda nao sao registradas em producao. Mesmo assim, a policy ja bloqueia producao sem allowlist explicita para evitar habilitacao acidental futura.
