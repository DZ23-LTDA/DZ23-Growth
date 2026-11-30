# F0 — Inventário de comercialização self-service

Data da auditoria: 26/07/2026  
Base auditada: `e2afe53` + branch `campanha/onda-2`  
Produção consultada somente por endpoints públicos e flags booleanas sanitizadas.

## Resposta executiva

O funil comercial não está ausente. O repositório contém descoberta pública de
preços, cadastro self-service, checkout real com Stripe/Woovi, webhooks
assinados e idempotentes e provisionamento automático de tenant, empresa,
proprietário, workspace, assinatura e primeiro acesso.

Em produção, `BILLING_CHECKOUT_PROVIDER=woovi`, Woovi está habilitado, chave e
verificador de webhook estão configurados, e SMTP também está configurado. O
endpoint público oferece Starter, Professional e Business; Enterprise permanece
fail-closed porque não há preço aprovado para os ciclos.

Isso prova disponibilidade técnica, não uma venda real ponta a ponta. Ainda
falta uma compra controlada para provar provedor → webhook → provisionamento →
e-mail → primeiro acesso no ambiente real.

## 1. Tela pública de planos e preços

**Existe.** A landing pública contém a seção `#precos`, carrega o catálogo e só
habilita checkout confirmado pela API:

- `src/pages/LandingPage.tsx:600-604` importa catálogo e elegibilidade.
- `src/pages/LandingPage.tsx:667-690` renderiza preços e resolve disponibilidade.
- `src/pages/LandingPage.tsx:755-797` habilita CTA real ou explica o bloqueio.
- `src/pages/LandingPage.tsx:1201-1215` expõe Starter e Professional.
- `src/app/router.tsx:249-252` publica checkout, sucesso e cancelamento.

Prova HTTP em produção: `/`, `/auth/register` e `/checkout?...` retornaram
`200 text/html`. `GET /api/billing/plans` retornou quatro planos ativos; Starter,
Professional e Business estavam disponíveis nos ciclos configurados, e
Enterprise estava indisponível.

## 2. Cadastro self-service sem administrador

**Existe.** O cadastro é orientado a plano e não depende de criação manual:

- `src/pages/auth/RegisterPage.tsx:12-43` define os quatro caminhos self-service.
- `src/pages/auth/RegisterPage.tsx:52-70` consulta disponibilidade no backend.
- `src/pages/auth/RegisterPage.tsx:87-134` só habilita planos confirmados.
- `src/pages/CheckoutPage.tsx:167-262` coleta responsável, e-mail e empresa e
  inicia Starter ou pagamento.
- `src/services/billing/billing-api-client.ts:169-180` chama public checkout e
  signup Starter sem autenticação prévia.
- `backend/api/src/plugins/public-billing.ts:43-52` registra ambos os contratos.

Não existe um `POST /api/auth/register` genérico: isso é intencional. A conta é
criada pelo fluxo de billing/provisionamento e recebe primeiro acesso seguro.

## 3. Checkout e integração de pagamento

**Existem e o provedor operacional foi decidido: Woovi.** Stripe permanece como
adapter alternativo configurado.

- `backend/api/src/app.ts:249-278` escolhe Woovi e injeta preços por plano/ciclo.
- `backend/api/src/app.ts:281-287` usa Stripe somente como alternativa.
- `backend/api/src/routes/billing/billing.handlers.ts:53-64` cria checkout público.
- `backend/api/src/routes/billing/billing.handlers.ts:298-332` publica somente
  ciclos cujo preço/provider estão realmente disponíveis.
- `backend/api/src/plugins/public-billing.ts:73-107` expõe webhooks Stripe/Woovi
  preservando o corpo bruto para verificação de assinatura.

Prova sanitizada em produção:

- provider `woovi`;
- Woovi habilitado;
- chave Woovi configurada;
- verificador Woovi configurado;
- Stripe e webhook Stripe configurados como fallback;
- SMTP configurado;
- `GET /api/webhooks/woovi` respondeu `status=ready`, método `POST`.

Nenhum valor de chave, segredo ou credencial foi lido ou impresso.

## 4. Idempotência do webhook

**Existe e está persistida.** A chave é o ID externo do evento, com unicidade no
banco; reentrega retorna duplicata e não reprovisiona:

- `backend/api/src/database/migration/scripts/20260703000000_billing_core.sql:217-230`
  cria `webhook_events` e índice único do evento.
- `backend/api/src/billing/webhooks/woovi-webhook.service.ts:76-99` consulta o
  evento persistido antes de processar e responde `duplicate`.
- `backend/tests/billing-backend-enterprise.test.ts:1245-1265` prova deduplicação
  Stripe.
- `backend/tests/billing-backend-enterprise.test.ts:1415-1451` prova deduplicação
  Woovi sem armazenar payload bruto.
- `backend/tests/billing-backend-enterprise.test.ts:1652-1740` prova que uma
  reentrega Woovi cria exatamente um provisionamento e uma auditoria de sucesso.

## 5. Provisionamento automático após pagamento

**Existe.** Checkout pago é provisionado pelo webhook assinado; Starter é
provisionado imediatamente sem cartão:

- `backend/api/src/routes/billing/billing.handlers.ts:66-78` provisiona Starter.
- `backend/api/src/billing/provisioning/provisioning.service.ts:84-98` separa
  Starter e checkout pago sobre o mesmo núcleo.
- `backend/api/src/billing/provisioning/provisioning.service.ts:168-190` aplica
  lock e torna o checkout idempotente.
- `backend/api/src/billing/provisioning/provisioning.service.ts:212-231` cria ou
  reutiliza tenant, empresa, proprietário, memberships e workspace.
- `backend/api/src/billing/provisioning/provisioning.service.ts:238-262` cria
  customer e subscription scoped.
- `backend/api/src/billing/provisioning/provisioning.service.ts:264-277` envia
  link de primeiro acesso.
- `backend/tests/billing-backend-enterprise.test.ts:599-646` prova replay sem
  duplicação e token persistido somente por hash.

## 6. Como um tenant é criado hoje

O caminho normal é **self-service**, não seed, SQL ou intervenção administrativa:

1. Starter: `POST /api/billing/starter/signup` provisiona imediatamente.
2. Pago: `POST /api/billing/checkout/public-session` cria cobrança; webhook
   assinado do provider chama `provisionFromCheckout`.
3. O serviço cria tenant/company/user/workspace, memberships de owner,
   customer/subscription e onboarding na mesma unidade lógica idempotente.
4. O responsável recebe token de primeiro acesso; somente o hash fica salvo.

Seeds e scripts existem para bootstrap/teste, mas não são o fluxo comercial.

## Lacuna operacional encontrada

O código e a configuração não provam sozinhos uma venda real. O próximo gate é
uma transação controlada de valor mínimo em conta autorizada, seguida de prova
sanitizada do webhook, provisionamento único, e-mail e primeiro login. Isso
envolve pagamento real/custo e deve ser estacionado até autorização do titular.

## Evidência de qualidade usada neste inventário

- frontend integral `286/286` em duas execuções verdes;
- backend integral `1387/1387`;
- typecheck, lints e build aprovados;
- scanner: `No versioned secrets detected`;
- marcadores `TODO/FIXME/XXX/HACK`: zero;
- simulações de conexão: zero.
