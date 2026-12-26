# Proteção na entrada (WAF)

Como ligar e como verificar a camada de proteção na frente do servidor. A configuração fica na conta do provedor de DNS, fora do código:
só considere a proteção ligada depois que o verificador (em "Conferir") passar.

O servidor já limita o uso por pessoa e por endereço em todas as rotas, com limite menor nas públicas. O WAF é a camada
da frente: barra pedido malicioso e excesso antes de chegar ao servidor.

## O que ligar (exemplo com Cloudflare; outro provedor tem os mesmos itens)

1. **DNS:** `www`, `app` e `api` com o proxy ligado (nuvem laranja). SSL/TLS em **Full (strict)**.
2. **Security > WAF > Managed rules:** ligar *Cloudflare Managed Ruleset* e *OWASP Core Ruleset* (ação: bloquear).
3. **Security > WAF > Rate limiting rules**, uma regra:
   - expressão: `(http.request.uri.path contains "/api/auth/") or (http.request.uri.path contains "/api/public/")`
   - 60 pedidos por minuto por IP; ação: bloquear por 1 minuto.
4. **Security > WAF > Custom rules**, uma regra de exceção para os avisos assinados não caírem no desafio de robô:
   - expressão: `(http.request.uri.path contains "/webhook")`; ação: *Skip* só para Bot Fight Mode e limite de uso.
5. **No servidor:** aceitar as portas 80 e 443 só dos endereços publicados pelo provedor.

## Conferir

```
node scripts/verificar-waf.mjs https://app.seudominio.com.br https://api.seudominio.com.br
```

Confere se cada endereço passa pelo provedor e se o pedido de teste é barrado. Para conferir também o item 5, acrescente
`--origem http://IP-DO-SERVIDOR`: o resultado esperado é a recusa. Repita depois de cada mudança de DNS ou de regra.
