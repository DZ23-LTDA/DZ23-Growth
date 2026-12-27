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
6. **No servidor, depois dos itens 1 e 5:** dizer à API quem é o proxy e quais são as faixas do provedor. Sem isso, todos os clientes
   aparecem com o endereço do provedor e dividem o mesmo limite de uso e de teste grátis.

   ```
   TRUST_PROXY_HOPS=1
   TRUST_PROXY_ADDRESSES=10.0.2.19,fd87:e96:4930::13
   TRUST_CDN_CLIENT_HEADER=cf-connecting-ip
   TRUST_CDN_RANGES=103.21.244.0/22,103.22.200.0/22,103.31.4.0/22,104.16.0.0/13,104.24.0.0/14,108.162.192.0/18,131.0.72.0/22,141.101.64.0/18,162.158.0.0/15,172.64.0.0/13,173.245.48.0/20,188.114.96.0/20,190.93.240.0/20,197.234.240.0/22,198.41.128.0/17,2400:cb00::/32,2606:4700::/32,2803:f800::/32,2405:b500::/32,2405:8100::/32,2a06:98c0::/29,2c0f:f248::/32
   ```

   - `TRUST_PROXY_ADDRESSES`: os endereços do Traefik na rede da API. Confira de novo sempre que o proxy ou a rede forem recriados.
   - `TRUST_CDN_RANGES`: a lista publicada em <https://www.cloudflare.com/ips/>, conferida em 26/12/2026. Confira a página antes de ligar e
     sempre que o provedor avisar mudança. Outro provedor: as faixas e o cabeçalho dele.
   - A API só lê o cabeçalho quando o pedido vem do proxy configurado e de uma dessas faixas. Sem a camada ligada, deixe as faixas vazias.
   - A API não sobe com faixa inválida, interna, reservada ou larga demais (menos de /11 no IPv4 e /20 no IPv6); a mensagem diz qual e por quê.
   - Em produção, sem `TRUST_PROXY_*`, a API sobe e grava o aviso `trust_proxy_missing` no registro.
7. **SSL/TLS > Origin Server > Authenticated Origin Pulls:** ligar, e exigir o certificado do provedor no Traefik. Assim só a conta da
   empresa no provedor chega ao servidor, e não qualquer um que use a rede dele.
8. **No servidor, em toda implantação:** conferir a hora sincronizada. `timedatectl` precisa mostrar `System clock synchronized: yes` e
   `NTP service: active`. Sem isso, os avisos da Stripe podem ser recusados e a retomada de uma renovação interrompida pode não acontecer.

## Renovação da assinatura: o que o suporte precisa saber

Depois de um estorno total, o servidor desliga a renovação na Stripe; se o cliente paga de novo, ele religa. O cancelamento pedido pelo
cliente no portal da Stripe é respeitado. Se a Stripe parar de responder no meio do desligamento, o servidor reconhece a própria parada pelo
horário, com 60 segundos de tolerância. Dois efeitos possíveis, os dois raros:

- **Hora do servidor mais de 60 segundos errada e parada interrompida:** quem paga continua com a renovação desligada e perde o acesso no fim
  do período, sem aviso. Correção: acertar a hora e religar a renovação no painel da Stripe.
- **Parada interrompida, cliente que retoma e cancela de novo no portal em menos de 60 segundos e depois paga:** o cancelamento dele é
  desfeito e o próximo ciclo pode ser cobrado, sem aviso. Correção: o suporte cancela a renovação no painel da Stripe e estorna a cobrança.

## Conferir

```
node scripts/verificar-waf.mjs https://app.seudominio.com.br https://api.seudominio.com.br
```

Confere se cada endereço passa pelo provedor e se o pedido de teste é barrado. Para conferir também o item 5, acrescente
`--origem http://IP-DO-SERVIDOR`: o resultado esperado é a recusa. Repita depois de cada mudança de DNS ou de regra.
