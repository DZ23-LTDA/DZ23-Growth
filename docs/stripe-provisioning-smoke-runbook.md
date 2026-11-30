# Stripe Provisioning Smoke Runbook

Este runbook valida o fluxo vendavel do DZ23 sem criar dados falsos em producao.

## Objetivo

Provar o caminho:

Landing -> checkout Stripe -> webhook assinado -> tenant -> company -> owner ->
membership -> licenca -> workspace -> e-mail primeiro acesso -> primeiro login.

## Regra de seguranca

Nao envie um `checkout.session.completed` falso assinado diretamente em producao.
Esse evento e tratado como fonte de verdade e pode criar tenant, company,
licenca e workspace sem pagamento real.

Use apenas:

- checkout real criado pela API publica ou autenticada
- evento real emitido pela Stripe
- pagamento de teste somente se a conta/provedor estiver em modo teste
- pagamento real controlado se o ambiente estiver em live

## Pre-checks

Executar e registrar:

```bash
curl -fsS https://api.dz23.com.br/api/health
curl -fsS https://api.dz23.com.br/api/live
curl -fsS https://api.dz23.com.br/api/ready
curl -fsS https://api.dz23.com.br/api/version
curl -fsS https://api.dz23.com.br/api/billing/plans
```

Resultado esperado:

- HTTP `200` em todos.
- `/api/ready` com database, redis, storage, aiMemory, auth, membership,
  companies e billing conectados.
- billing `repository=drizzle`.
- Stripe gateway configurado.

## Webhook negativo seguro

Enviar payload sem assinatura:

```bash
curl -sS -X POST https://api.dz23.com.br/api/webhooks/stripe \
  -H "Content-Type: application/json" \
  -d '{"id":"evt_unsigned_smoke","type":"checkout.session.completed","data":{"object":{"id":"cs_should_not_process"}}}'
```

Resultado esperado:

- HTTP `400`.
- `error.code=STRIPE_SIGNATURE_MISSING`.
- Nenhum tenant/company/licenca/workspace criado.

## Smoke de checkout publico

Usar a tela publica ou o script:

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_CHECKOUT=true \
npm --prefix backend run production:smoke
```

Resultado esperado:

- `POST /api/billing/checkout/public-session`: HTTP `200`.
- Redirect Stripe criado.
- Nao imprimir URL da sessao no relatorio publico.

## Smoke real de provisionamento

1. Abrir `https://www.dz23.com.br`.
2. Escolher plano Professional ou Business.
3. Preencher com e-mail novo exclusivo do teste.
4. Concluir pagamento no Stripe.
5. Confirmar no painel Stripe que o evento `checkout.session.completed` foi
   entregue para `https://api.dz23.com.br/api/webhooks/stripe`.
6. Confirmar que o webhook retornou `2xx`.
7. No ambiente operacional, validar sem imprimir secrets:
   - onboarding request criado para o checkout session real
   - tenant criado
   - company criada
   - owner criado como pending ou active conforme etapa
   - tenant membership `tenant_owner`
   - company membership `company_owner`
   - workspace criado
   - billing customer criado
   - subscription ativa
   - licenca ativa
   - token de primeiro acesso armazenado apenas como hash
   - executar o verificador operacional com o ID real da Checkout Session:

```bash
CHECKOUT_SESSION_ID=cs_... npm --prefix backend run billing:provisioning:verify
```

   Resultado esperado:

   - `ok=true`
   - `checkoutSessionId` mascarado
   - `tenant`, `company`, `user`, `workspace`, `customer` e `subscription`
     presentes
   - `setupTokenHashOnly=true`
   - nenhum token, senha, hash completo ou secret impresso
8. Confirmar recebimento do e-mail de primeiro acesso.
9. Abrir `/onboarding/first-login?token=...` pelo link recebido.
10. Definir senha forte.
11. Executar novamente o verificador em modo final, sem imprimir o token:

```bash
CHECKOUT_SESSION_ID=cs_... \
REQUIRE_ONBOARDING_COMPLETED=true \
REQUIRE_ONBOARDING_EMAIL_SENT=true \
npm --prefix backend run billing:provisioning:verify
```

   Resultado esperado:

   - `ok=true`
   - `onboarding.status=completed`
   - `onboarding.setupTokenConsumed=true`
   - `onboarding.emailStatus=sent`
   - `completionMissing=[]`
   - `emailMissing=[]`
   - nenhum token, senha, hash completo ou secret impresso
12. Fazer login.
13. Confirmar dashboard, workspace, billing/license e logout.

## Evidencia esperada

Registrar no relatorio:

- checkout session criada: sim/nao, ID mascarado
- evento Stripe entregue: sim/nao
- webhook HTTP: status
- tenant/company/workspace criados: sim/nao
- owner ativado no primeiro acesso: sim/nao
- onboarding completo e setup token consumido: sim/nao
- licenca ativa: sim/nao
- e-mail entregue: sim/nao
- login do owner: sim/nao
- logout e `/api/auth/me` apos logout `401`: sim/nao

Nunca registrar:

- senha
- setup token
- access token
- refresh token
- webhook secret
- Stripe secret key
- payload bruto com dados sensiveis

## Criterio de aceite

O fluxo e aprovado quando:

- Checkout real conclui na Stripe.
- Webhook real assinado e processado.
- Provisionamento cria todos os registros esperados.
- Primeiro acesso ativa o owner sem expor token/senha.
- Login do owner funciona.
- Billing e license aparecem corretos para o workspace.
