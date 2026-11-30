# Analytics server-side — DZ23

**Fase atual:** somente servidor. Nenhum SDK de analytics é carregado no
navegador público, nenhuma origem de analytics foi aberta na CSP, nenhum cookie
de rastreamento é gravado e nenhum banner de consentimento é necessário para o
que está implementado.

## Provider

| Item | Valor |
| --- | --- |
| Provider | PostHog (`PostHogAnalyticsProvider`) |
| Transporte | `POST {POSTHOG_HOST}/batch/` por HTTP direto, sem SDK |
| Credencial | `POSTHOG_KEY` — chave de **ingestão** do projeto (`phc_…`) |
| Host | `POSTHOG_HOST` (produção: `https://us.i.posthog.com`) |
| Timeout | 2.500 ms, via `AbortSignal.timeout` |
| Sem configuração | `NoopAnalyticsProvider` — o produto sobe igual |

A chave de ingestão é pública por natureza: é a mesma que um SDK de navegador
exporia. Não é credencial administrativa e não dá leitura ao projeto. Ainda
assim ela nunca é registrada em log, e o `createAnalytics` **recusa** subir com
PostHog se o valor não tiver o prefixo `phc_` — uma chave pessoal colada no
lugar errado desliga o analytics em vez de ir para a rede.

## Arquitetura

```
domínio  →  AnalyticsService  →  AnalyticsProvider  →  PostHog
            (taxonomia,          (interface)
             minimização,
             fila, timeout)
```

O domínio importa apenas `analytics/index.js`. Nenhum controller ou service
fora de `api/src/analytics/` conhece o formato de payload, o endpoint ou o SDK
do PostHog — e há teste de arquitetura que falha se isso mudar
(`tests/analytics-architecture-guard.test.ts`). Trocar de provider é escrever
outra implementação de `AnalyticsProvider`.

## Taxonomia

Fonte única: `api/src/analytics/analytics.taxonomy.ts`. O nome do evento é um
tipo TypeScript — capturar um evento não declarado não compila.

### SERVER_OBSERVABLE — implementados

| Evento | Etapa do funil | O que prova o evento | Propriedades |
| --- | --- | --- | --- |
| `signup_completed` | cadastro | `AccountFlowService.register` retornou ok — credencial gravada | `signup_method` |
| `login_succeeded` | ativação | credencial válida + usuário ativo + membership resolvido | `effective_role`, `session_issued` |
| `onboarding_completed` | onboarding | recibo gravado com o evento de auditoria `onboarding.completed` | `activation_status`, `business_type`, `activated_modules_count`, `unavailable_modules_count` |
| `tenant_provisioned` | empresa | `checkout.session.completed` do tipo `tenant_provisioning` aplicado | `plan_code`, `billing_provider`, `checkout_session_id` |
| `checkout_started` | checkout | sessão criada e aceita pelo provedor de pagamento | `plan_code`, `interval`, `billing_provider`, `checkout_scope`, `checkout_session_id` |
| `payment_confirmed` | pagamento | `invoice.paid` reconciliado no webhook | `plan_code`, `billing_provider` |
| `subscription_activated` | ativação | `customer.subscription.created` com status `active` | `plan_code`, `billing_provider` |
| `subscription_cancelled` | retenção | `customer.subscription.deleted` reconciliado | `plan_code`, `billing_provider`, `cancel_at_period_end` |

Todo evento carrega ainda `tenant_id`, `company_id` (quando existem) e
`funnel_stage`.

### Medido no navegador, validado e registrado pelo servidor

| Evento | Etapa | O que prova o evento | Propriedades |
| --- | --- | --- | --- |
| `web_vital_reported` | visitante | medição do `PerformanceObserver` do navegador de quem visita, enviada ao endpoint público e validada antes de aceitar | `metrica`, `valor`, `avaliacao`, `rota`, `tipo_de_conexao`, `e_movel` |

LCP, CLS e INP descrevem o que a pessoa viveu na tela dela — não existem no
servidor. O INP em particular **só** pode ser observado em campo: nenhuma
medição de laboratório o produz. A outra fonte seria o CrUX, que depende de
volume de tráfego e de chave de API do Google.

Custo: a biblioteca `web-vitals` pesa **3,3 KiB comprimida**, carrega depois da
hidratação e envia por `sendBeacon`, fora do caminho crítico.

O que essa medição **não** faz, de propósito:

- não grava cookie nem nada em armazenamento local;
- não gera identificador de visitante — quem volta amanhã não é reconhecido;
- não envia URL completa, referenciador, IP, tela nem fonte de tráfego;
- o `distinct_id` é aleatório **por medição**, não por pessoa.

Por isso não há banner de consentimento: não há dado pessoal envolvido.

O endpoint `POST /api/public/web-vitals` é aberto, e por isso desconfia de
tudo: aceita só as três métricas declaradas, exige faixa de valor plausível,
reduz a rota a uma lista fechada (qualquer outra vira `outra`, para que um
caminho autenticado nunca seja ecoado), recusa campo não declarado e tem limite
de requisições por janela.

Uma guarda importante no cliente: a pré-renderização roda um navegador de
verdade contra um servidor local a cada build. Sem ela, todo build mandaria
métricas da máquina de quem compila para dentro dos dados de produção. Há teste
que verifica isso em quatro nomes de host locais.

### CLIENT_REQUIRED — declarados e **não** emitidos

| Evento | Por que o servidor não vê |
| --- | --- |
| `landing_cta_clicked` | clique que não gera request próprio |
| `whatsapp_contact_started` | o CTA aponta direto para `wa.me` |
| `landing_section_viewed` | scroll/viewport, puramente local |

Estes existem na taxonomia para ficar **registrado o que não está sendo
medido**. O `AnalyticsService` recusa capturá-los; há teste que falha se algum
call site tentar. Medir `whatsapp_contact_started` server-side exigiria um
redirect próprio, colocando a API no caminho do contato do visitante — o custo
de indisponibilidade não compensa o dado.

## Regras que o código garante

**1. Evento é fato, não intenção.** `payment_confirmed` sai da reconciliação do
webhook, nunca da página de sucesso. Um evento com assinatura inválida ou tipo
não suportado não emite nada. Renovação mensal conta `payment_confirmed` e
**não** `subscription_activated` — senão o mesmo cliente "ativaria" todo mês.

**2. Retry não infla métrica.** Cada evento de cobrança leva `dedupeKey` =
`stripe:{event.id}:{evento}`, enviado como `$insert_id`. A reentrega já é
barrada pela checagem de duplicata do webhook; o `$insert_id` é a segunda
barreira, no lado do PostHog.

**3. Minimização por allowlist.** O serviço monta as propriedades a partir da
taxonomia, não do que o call site mandou. Chave não declarada é descartada
antes de sair do processo. O payload da Stripe carrega `ownerEmail`,
`ownerName` e `companyName` — nenhum deles chega ao PostHog, e há teste que
verifica isso pelo conteúdo serializado.

**4. Identidade pseudônima.** `distinct_id` é `user_{uuid}`, `tenant_{uuid}` ou
`anon_{checkout_session_id}` — sempre identificador interno, nunca e-mail,
telefone ou documento. O `checkout_session_id` aparece em `checkout_started` e
em `tenant_provisioned`: é ele que liga o visitante ao cliente no funil sem
carregar dado pessoal.

**5. Analytics não decide nada.** O PostHog jamais determina tenant, papel,
entitlement, cobrança ou permissão. É saída, nunca entrada.

**6. Falha de analytics não quebra o produto.** `capture()` é síncrono, não faz
rede e nunca lança. Provider fora do ar: o lote é descartado com log de aviso e
a venda, o cadastro e o pagamento seguem. O buffer tem teto (500 eventos) para
que um destino parado não vire vazamento de memória.

## Entrega e perda

Não foi criada infraestrutura nova de outbox. Avaliação (item 9 do pedido):

- O outbox existente (`pos/pos.integration-outbox.ts`) é específico de PDV e
  está em modo diagnóstico (`canProcess: false`) — não serve.
- Os eventos de cobrança já têm registro durável próprio: `billing_events` e
  `webhook_events` gravam cada webhook processado, com o `stripeEventId`.

Consequência honesta: se o processo morrer entre o `capture()` e o flush, o
evento de analytics se perde — **mas o fato de negócio não**, porque continua em
`billing_events`. Reprocessar analytics a partir dessa tabela é possível a
qualquer momento, com o mesmo `$insert_id`, sem duplicar. Transformar o PostHog
em dependência síncrona do pagamento seria pior.

## Funil

```
VISITANTE ──(CLIENT_REQUIRED, não medido)
   ↓
CADASTRO ──── signup_completed
   ↓
CHECKOUT ──── checkout_started        ─┐ ligados por checkout_session_id
   ↓                                    │
PAGAMENTO ─── payment_confirmed         │
   ↓                                    │
EMPRESA ───── tenant_provisioned      ─┘
   ↓
ATIVAÇÃO ──── subscription_activated / login_succeeded
   ↓
PRIMEIRO VALOR ──(ainda não instrumentado)
```

`PRIMEIRO VALOR` está declarado como etapa mas **não** tem evento emitido:
ainda não existe no backend um ponto que prove "primeiro valor entregue" de
forma inequívoca. Inventar esse evento produziria funil bonito e falso.

## Eventos avaliados e não implementados

A lista pedida foi avaliada evento a evento contra o código real. O critério do
item 4 — *o evento deve representar fato comprovado* — reprovou estes:

| Evento | Por que não |
| --- | --- |
| `signup_started` | o cadastro é uma única chamada; não existe início separado do fim |
| `integration_connected` | **não há teste real de conexão** no `integration-connections`. Emitir ao salvar a chave seria exatamente o falso positivo que o item 4 proíbe |
| `plan_selected` | escolher plano na tela não gera request próprio — é CLIENT_REQUIRED |
| `subscription_upgraded` / `subscription_downgraded` | a Stripe entrega `customer.subscription.updated` sem o plano anterior; distinguir subida de descida exigiria comparar com o estado local antes da escrita. Fica registrado como lacuna, não implementado às cegas |
| `first_value_completed` | "primeiro valor" não tem definição de negócio fechada. Sem definição, qualquer evento seria arbitrário |

## Por que 200 não é prova

Verificado empiricamente contra `us.i.posthog.com` neste servidor:

| Requisição | Chave inválida | Chave provisionada |
| --- | --- | --- |
| `POST /batch/` | **200** `{"status":"Ok"}` | 200 `{"status":"Ok"}` |
| `POST /decide/?v=3` | **401** `authentication_failed` | 200 + config do projeto |

A ingestão aceita qualquer coisa. Um smoke test que olhasse só o código HTTP de
`/batch/` declararia o analytics operante com a credencial completamente
quebrada. Por isso `PostHogAnalyticsProvider.verifyCredential()` usa `/decide/`,
e o `npm run analytics:smoke` separa explicitamente credencial, transporte e
persistência.

**Persistência continua não verificável automaticamente.** Ler eventos de volta
exige uma chave pessoal (`phx_`) com leitura no projeto 495646; só a chave de
ingestão está provisionada. Enquanto isso, a confirmação de que o evento
apareceu é manual, no painel do PostHog.

## Observabilidade do próprio analytics

No boot, a API loga `analytics provider resolved` com `provider` e `configured`
— sem a chave. Falha de entrega loga `analytics delivery failed` com o status,
sem corpo de resposta. Estouro de buffer loga a contagem descartada.

## Fase client-side (futura, não habilitada)

A arquitetura está pronta: bastaria um provider client e um endpoint próprio.
Não será habilitada silenciosamente. Se a auditoria demonstrar necessidade
comercial real, a ativação exige registrar antes: benefício, quais eventos são
impossíveis server-side, impacto no PageSpeed, impacto na CSP e impacto de
consentimento/LGPD. A ordem obrigatória seria consentimento → carregar
analytics → eventos permitidos.

## Testes

| Arquivo | Cobre |
| --- | --- |
| `tests/analytics-service.test.ts` | não-bloqueio, não-propagação de falha, allowlist, recusa de CLIENT_REQUIRED, identidade, teto de buffer, payload PostHog, seleção de provider |
| `tests/analytics-billing-instrumentation.test.ts` | evento só no fato provado, sem duplicata no retry, sem PII do payload Stripe, webhook funciona sem analytics |
| `tests/analytics-architecture-guard.test.ts` | domínio não acoplado ao PostHog, todo evento capturado está declarado, nenhum CLIENT_REQUIRED emitido |
