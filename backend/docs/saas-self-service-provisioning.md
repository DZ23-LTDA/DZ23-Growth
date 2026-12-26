# DZ23 SaaS Self-Service Provisioning

Este fluxo permite vender o DZ23 sem intervenção manual:

1. Landing page envia o cliente para `/checkout?plan=<starter|professional|business|enterprise>&cycle=<monthly|yearly>`.
2. Visitante informa nome, e-mail, empresa, CNPJ ou CPF e WhatsApp opcional. Para o teste grátis, confirma o e-mail com um
   código de 6 números (`POST /api/billing/checkout/trial-verification`); para contratar sem teste, `trial: false`.
3. Starter chama `POST /api/billing/checkout/public-session` com provedor Stripe e cria a assinatura com teste grátis de 14 dias, sem cartão (D19). Pendente: o código atual (`stripe-node.gateway.ts`) ainda usa `trial_period_days: 30` com o cartão coletado no checkout hospedado; o ajuste para D19 está a confirmar na F8.
4. Os demais planos chamam o mesmo endpoint somente quando `GET /api/billing/plans` expõe checkout ativo para o ciclo escolhido.
5. Backend cria uma sessao de checkout no Stripe, único provedor de cobrança (D10).
6. A sessao recebe metadata de provisioning, sem secrets:
   - `checkoutType=tenant_provisioning`
   - `ownerEmail`
   - `ownerName`
   - `companyName`
   - `tenantSlug`
   - `companySlug`
   - `planCode`
   - `interval`
7. O provedor chama o webhook assinado:
   - Stripe: `POST /api/webhooks/stripe` para `checkout.session.completed`.
8. Webhook assinado processa o evento pago valido e idempotente.
9. Backend cria de forma idempotente:
   - tenant
   - company
   - owner pending
   - tenant membership `tenant_owner`
   - company membership `company_owner`
   - billing customer
   - subscription
   - workspace
   - onboarding request
10. O token de primeiro acesso é opaco, retornado apenas no e-mail, e somente o hash SHA-256 é persistido.
11. Cliente abre `/onboarding/first-login?token=...`, define senha e faz login.

## Endpoints

### Starter com teste grátis

Decisão D19: teste grátis de 14 dias, sem cartão. O antigo endpoint gratuito foi retirado das rotas públicas para impedir criação de assinaturas sem cobrança futura. Hoje o Starter usa o checkout público Stripe com `trial_period_days=30` e coleta de cartão; a mudança para 14 dias sem cartão ainda não foi implementada (a confirmar na F8).

```json
{
  "ownerEmail": "cliente@empresa.com",
  "ownerName": "Cliente",
  "companyName": "Empresa",
  "phone": "+5561999999999"
}
```

### `POST /api/billing/checkout/public-session`

Publico, sem JWT, usado antes da conta existir para planos pagos com checkout
ativo no provider.

```json
{
  "ownerEmail": "cliente@empresa.com",
  "ownerName": "Cliente",
  "companyName": "Empresa",
  "phone": "+5561999999999",
  "planCode": "professional",
  "interval": "monthly",
  "successUrl": "https://app.dz23.com.br/checkout/success?plan=professional&cycle=monthly&firstAccess=1",
  "cancelUrl": "https://app.dz23.com.br/checkout/cancel?plan=professional&cycle=monthly"
}
```

Com teste grátis, o corpo leva também `document` (CNPJ ou CPF) e `trialVerification: { id, code }`. Vale um teste por e-mail
e por documento; o servidor guarda só HMAC. Sem disponibilidade: `409 BILLING_TRIAL_NOT_AVAILABLE`, igual para qualquer motivo.

### `POST /api/billing/checkout/trial-verification`

Público, com limite de pedidos. Corpo: `{ "ownerEmail": "...", "document": "..." }`. Responde `verificationId` e `expiresAt`, sempre
do mesmo jeito, e manda o código ao e-mail (15 minutos, 5 tentativas, 5 códigos por hora).

### `POST /api/onboarding/complete`

Público, usado apenas com token de primeiro acesso.

```json
{
  "token": "opaque-token-from-email",
  "password": "senha-forte-com-12-ou-mais-caracteres"
}
```

## Segurança

- Nenhuma senha temporária é criada.
- Nenhum token bruto de onboarding é persistido.
- Webhook Stripe exige assinatura valida.
- URLs de retorno precisam ter a origem de `APP_PUBLIC_URL`.
- Planos pagos self-service aceitos pelo schema: `professional`, `business` e
  `enterprise`; na pratica, cada ciclo so inicia checkout quando o provider
  retorna disponibilidade em `GET /api/billing/plans`.
- `starter` usa exclusivamente Stripe no checkout self-service para garantir o teste grátis (14 dias sem cartão, D19; ver pendência no passo 3) e a cobrança recorrente posterior.
- `enterprise` usa checkout self-service quando pelo menos um Price ID Stripe
  Enterprise real estiver configurado; se estiver ausente, o backend falha
  fechado com `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.

## Operação

Antes do go-live, confirme:

- `STRIPE_SECRET_KEY` e `STRIPE_WEBHOOK_SECRET` configurados e rotacionados.
- Price IDs Stripe dos planos e ciclos vendidos configurados no runtime.
- `RESEND_API_KEY` configurada se o envio de primeiro acesso deve ser automático.
- `SMTP_FROM` com remetente verificado.
- Migrações do banco aplicadas (`npm run db:migration:run`: linha de base `20261128100000_baseline_dz23_v1.sql` e as migrações para a frente; a cadeia antiga, com `saas_onboarding`, foi absorvida pela linha de base na F0-C2).
- Frontend publicado com `VITE_API_URL=https://api.dz23.com.br`.
- `npm run smoke:public` verde no workspace frontend.
- Prova paga real em janela controlada: um checkout Stripe concluído, webhook
  real assinado recebido, idempotência validada por redelivery e
  tenant/company/owner/membership/workspace/licença e e-mail de primeiro acesso
  criados.
- Smoke autenticado e checkout validado com credenciais operacionais seguras.
