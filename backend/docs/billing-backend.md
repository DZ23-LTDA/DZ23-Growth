# Billing Backend Enterprise

O Billing Backend do DZ23 e backend-first, persistente e integrado a gateways
seguros de pagamento. Em producao, checkout e portal dependem exclusivamente de
variaveis configuradas no ambiente seguro do Coolify; secrets nunca ficam em
Git, docs, logs ou frontend.

## Arquitetura

- `api/src/billing/customers`: customer de billing por tenant/company, mantendo campos legados Stripe enquanto a migration atual nao for generalizada.
- `api/src/billing/subscriptions`: cancelamento, reativacao e mudanca futura de plano.
- `api/src/billing/plans`: catalogo Starter, Professional, Business e Enterprise carregando product/price ids por env.
- `api/src/billing/licenses`: validacao de licenca, trial, cancelamento, suspensao e grace period.
- `api/src/billing/webhooks`: assinatura por provedor e idempotencia por identificador de evento do provedor.
- `api/src/billing/invoices`: eventos estruturais de invoice.
- `api/src/billing/checkout`: checkout session via gateway selecionado por env.
- `api/src/billing/portal`: billing portal do Stripe; sem gateway configurado, responde com erro controlado.
- `api/src/billing/usage`: contratos de contadores de uso.

## Banco

A migration `20260703000000_billing_core.sql` cria customers, plans, plan features, feature flags, subscriptions, items, licenses, invoices, events, webhook ledger, usage counters, payment attempts e audit.

Todas as tabelas possuem UUID, timestamps, `deleted_at`, campos de auditoria, tenant/company scope, indices e constraints.

## Provedores de pagamento

O gateway ativo e definido por `BILLING_CHECKOUT_PROVIDER`, que so aceita
`stripe` (padrao); a API recusa iniciar com outro valor:

- `stripe`: exige `STRIPE_SECRET_KEY` e falha fechado se nao estiver configurada.

`GET /api/billing/plans` expoe, por plano, o campo `checkout` com o provedor
ativo, o ambiente seguro `test|live|unknown` e a disponibilidade mensal/anual.
Stripe e classificado pelo prefixo oficial da chave. Nenhum secret ou URL completa e devolvido. O
frontend deve usar esse contrato em vez de inferir disponibilidade diretamente
de IDs Stripe.

Smokes autenticados somente criam sessao/cobranca quando esse campo informa
`test`. Em `live` ou `unknown`, eles validam catalogo, tela e autorizacao sem
enviar o POST que mutaria o provedor. A prova de pagamento live exige uma
operacao comercial explicitamente autorizada e fica fora de auditorias seguras.

O contrato interno de checkout e `BillingCheckoutGateway`. `StripeBillingGateway`
permanece apenas como alias de compatibilidade para codigo/testes legados. Novos
provedores devem implementar o contrato generico, nao depender de nomes Stripe.

### Stripe

Variaveis suportadas:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_CONNECT_WEBHOOK_SECRET` (quando o destino Stripe Connect estiver habilitado)
- `STRIPE_PRODUCT_*`
- `STRIPE_PRICE_*_MONTHLY`
- `STRIPE_PRICE_*_SIX_MONTH`
- `STRIPE_PRICE_*_YEARLY`

Product/Price IDs nao sao secrets, mas continuam sendo configuracao de
ambiente: mantenha valores reais somente no Coolify/runtime. Exemplos e
frontend devem usar placeholders ou contratos de plano, nunca IDs reais do
catalogo Stripe. `STRIPE_SECRET_KEY` e `STRIPE_WEBHOOK_SECRET` devem existir
somente no ambiente seguro do Coolify. Sem gateway Stripe configurado, checkout
e portal falham fechado com erro sanitizado.

O endpoint separado de Connect e `POST /api/webhooks/stripe/connect`. Ele usa
`STRIPE_CONNECT_WEBHOOK_SECRET`, registra eventos assinados com idempotencia
propria e, nesta fase, nao aplica sozinho ledger, repasse, estorno ou disputa;
esses handlers de dominio devem ser implementados antes de declarar o
marketplace financeiro como pronto.

Starter e Enterprise podem existir como planos comerciais sem checkout publico
enquanto nao houver Product/Price no Stripe. Nesse caso, deixe os respectivos
`STRIPE_PRODUCT_*` e `STRIPE_PRICE_*` vazios e mantenha o comportamento
controlado pelo catalogo/seed.

Enterprise so tem checkout automatico quando pelo menos um Price ID
`STRIPE_PRICE_ENTERPRISE_MONTHLY` ou `STRIPE_PRICE_ENTERPRISE_YEARLY` estiver
configurado. Sem esses valores, o backend expoe o plano como ativo, mas marca o
checkout como indisponivel. Para tornar essa regra obrigatoria no go-live,
configure `REQUIRE_ENTERPRISE_CHECKOUT=true`; nesse modo, `npm run
production:check` falha com `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.

Quando o checkout Stripe concluido veio de checkout publico pago
(`checkoutType=tenant_provisioning`), o webhook provisiona tenant, company,
owner, memberships, subscription, onboarding token e primeiro acesso. Quando o
checkout concluido veio de checkout autenticado (`checkoutType=authenticated`),
o webhook ativa ou troca a assinatura da company existente, atualizando plano,
intervalo, periodo corrente e licenca associada pelo `BillingRepository`.

O onboarding self-service nao depende de contato humano. O owner nasce como
usuario `pending`, recebe o fluxo de primeiro acesso e ganha membership
`tenant_owner`/`company_owner`. Se um owner ainda `pending` for reutilizado por
novo checkout self-service, os vinculos ativos antigos desse usuario sao
restringidos ao tenant/company mais recente antes da conclusao do
provisionamento, evitando escopo multi-tenant ambiguo antes do primeiro login.

## Persistencia

Em runtime, Billing usa `BillingRepositoryFactory`:

- banco conectado: `DrizzleBillingRepository`
- `development/test` sem banco: fallback in-memory controlado
- `production` sem banco: `BILLING_UNAVAILABLE`

O fallback in-memory nao deve ser usado silenciosamente em producao.

## Seed de planos

O comando production-safe `npm run billing:plans:seed` popula ou atualiza de forma idempotente:

- Starter
- Professional
- Business
- Enterprise

O seed grava em `plans.limits` os limites da D18 (fonte: `backend/shared/src/plan-matrix.ts`) e roda sozinho a cada deploy: o `CMD` da imagem executa `billing-plans-seed.js` com a credencial do migrator logo depois das migrações. No ambiente local, `npm run seed:empresas-teste` também roda o seed antes de criar as empresas de teste. Ao mudar limite ou preço na matriz, basta publicar — o próximo start atualiza o catálogo.

### Limites aplicados (D6b)

`PlanLimitService` (`billing/usage/plan-limit.service.ts`, exposto em `app.billing.limits`) aplica os limites no ponto de entrada de cada ação, com erro estável `402 PLAN_LIMIT_REACHED` e mensagem para leigo ("Seu plano permite até N … Faça upgrade em Configurações > Plano."):

- usuários: convite em `POST /api/users/invitations` e mudança de papel/status em `PATCH /api/users/:id/membership` que passe a ocupar vaga (contador → operador, suspenso → ativo); reconvite de quem saiu (revogado, desativado, suspenso) também conta. O contador — papel `accountant` — não conta. Contagem e criação acontecem dentro de `withCountedLimit`, com `pg_advisory_xact_lock` por empresa: convites simultâneos não passam juntos do limite, e a checagem vem antes de criar o usuário (D6c). Aceitar um convite só ativa associação `invited`;
- números de WhatsApp: `POST /api/whatsapp/evolution/connect` (instância nova);
- notas fiscais por mês: `POST /api/fiscal/documents` — confere a cota antes de reservar a referência (402 cedo), gasta só depois que o insert da reserva vence (replay não gasta) e devolve quando o provedor recusa antes de emitir (`FISCAL_PROVIDER_REJECTED`, `..._CREDENTIAL_REJECTED`, `..._UNREACHABLE`; timeout não devolve, pode ter emitido);
- mensagens da Sofia por mês: antes de cada chamada ao modelo na Sofia Enterprise (sem cota, não chama o LLM); devolve quando o provedor falha e a resposta pronta é usada; rota sem empresa não chama o modelo (resposta neutra);
- armazenamento: reserva por arquivo em `storage_quota_reservations` (migração `20261128170000`). O pedido de upload (`/api/assets/upload-requests`, `/api/documents/uploads`) reserva até o fim da URL assinada + 10 min; concluir confirma; falha ao pedir, exclusão do arquivo ou do documento devolvem; reserva não confirmada vence sozinha. O uso é a soma das reservas que contam; nunca fica negativo; repetir reserva, confirmação ou devolução não muda o total;
- empresas: `assertCanAdd({ key: 'companies' })` pronto; hoje nenhuma rota pública cria empresa (só o checkout, que cria uma).

Cotas mensais usam `usage_counters` (por empresa, RLS por tenant+empresa), com soma atômica que não passa do limite e devolução que não fica abaixo de zero. `-1` = sem limite (uso justo). Sem assinatura válida: `402 BILLING_LICENSE_REQUIRED`.

### Teste grátis, fatura e licença (D6c)

- O cliente Stripe fixa `apiVersion: 2026-06-24.dahlia` (`STRIPE_API_VERSION`). Nessa versão o período fica em `items.data[].current_period_end` e a assinatura da fatura em `parent.subscription_details.subscription`; os dois formatos antigos só são lidos como reserva.
- O provisionamento do checkout público lê a assinatura na Stripe e grava status, `trialEndsAt` e `currentPeriodEnd` dela; sem a Stripe, usa `TRIAL_DAYS` e registra `subscription_snapshot_failed`. Teste mais longo que `TRIAL_DAYS` é aceito e registrado (`trial_longer_than_plan`).
- `invoice.paid` só promove a `active` com pagamento real (`amount_paid > 0` e fora de `billing_reason = subscription_create`); a fatura de R$ 0 do teste não ativa nada. Fatura paga não reabre assinatura cancelada ou pausada.
- `customer.subscription.*` com status desconhecido ou ausente não muda nada (nunca vira `active` por padrão); `'active'` com `trial_end` ainda no futuro não encerra o teste. Assinatura desconhecida só nasce por `checkout.session.completed` do checkout autenticado.
- Licença: `trialing` só vale com `trialEndsAt` no prazo; `active` sem `currentPeriodEnd` depois do fim do teste é negado (`BILLING_LICENSE_PERIOD_UNKNOWN`); `trialEndsAt` no futuro não libera `incomplete`, `incomplete_expired`, `unpaid` nem `past_due`.
- A trilha (`webhook_processed`, `webhook_duplicate`, `webhook_failed`) e o analytics usam o escopo da assinatura achada pelo id Stripe, nunca o metadata.

### Correções da D6d (auditorias Codex e Qwen da D6c)

- Licença: `active` sem `currentPeriodEnd` é sempre negado (`BILLING_LICENSE_PERIOD_UNKNOWN`), com ou sem teste. Fixtures, seed e `test-user:upsert` gravam período.
- Checkout autenticado: se a leitura da assinatura na Stripe falhar, nada é gravado; registra `subscription_snapshot_failed` e responde 503 (`STRIPE_SUBSCRIPTION_SNAPSHOT_UNAVAILABLE`) para a Stripe reenviar (até 3 dias). Sem leitor configurado ou status desconhecido, grava `incomplete` (sem acesso) até o `customer.subscription.*`. Intervalo ausente ou fora do catálogo assume mensal e registra `checkout_interval_unknown`.
- Ordem dos eventos: `subscriptions.last_stripe_event_at` (migração `20261128180000`) guarda o `event.created` do último `customer.subscription.*` aplicado; evento mais antigo é ignorado. Criação/atualização não reabrem `canceled` nem `incomplete_expired`; `deleted` vale sempre.
- Provisionamento: status informado pela Stripe vale como veio (sem teste grátis local para `canceled`, `incomplete`, `incomplete_expired`, `past_due`, `unpaid`); `TRIAL_DAYS` só quando a leitura falhou ou `trialing` veio sem `trial_end`.
- `payment_confirmed` (analytics) conta toda fatura com valor pago, inclusive a primeira (`subscription_create`); a promoção a `active` continua exigindo cobrança fora da abertura.
- Trava de limite: `UsageLockGate` põe a mesma chave em fila na memória (sem conexão) e limita as travas simultâneas à metade do pool (mínimo 1), para o corpo de quem tem a trava sempre achar conexão. Com `DATABASE_POOL_MAX=1` não há folga: use pool ≥ 2.
- Armazenamento: concluir confirma a cota antes de mover o objeto (402 sem gravar nada); se mover ou gravar o registro falhar, a confirmação volta; excluir de novo um arquivo/documento já excluído devolve a reserva (idempotente). `dz23_app` não tem mais `DELETE` em `storage_quota_reservations`.
- Fiscal: sem `billing` registrado antes, as rotas fiscais não sobem (`BILLING_REQUIRED_FOR_FISCAL_QUOTA`). Só devolve a nota quando o pedido não saiu (`FISCAL_PROVIDER_UNREACHABLE`: recusa de conexão, DNS); conexão caída depois de conectar vira `FISCAL_PROVIDER_CONNECTION_LOST` e não devolve. Falha ao desfazer a reserva ou devolver a cota é registrada no log e o erro original sobe.

### Correções da D6f (auditorias Codex, Qwen e DeepSeek da D6e)

- Reativação (DEC-53 ampliada): `POST /api/billing/subscriptions/reactivate` não reativa nada localmente, de nenhum status (inclusive `past_due`, `unpaid`, `incomplete`, `paused`). Responde 409 `BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT` e o banco não muda; assinatura inexistente ou de outra empresa continua 404. Retomar é pela Stripe: pagar/retomar no Portal (`POST /api/billing/portal/session`) — o webhook traz o novo estado — ou, se encerrada, novo checkout.
- Trava por assinatura: o cancelamento local e a gravação do provisionamento ficam sob a mesma trava (advisory, por id Stripe) do webhook, relendo o estado dentro dela. A trava também funciona sem tenant (só pelo id Stripe).
- Deleted antes de existir localmente: `customer.subscription.deleted` (ou created/updated já `canceled`/`incomplete_expired`) de assinatura desconhecida, sob a trava, relê e, se continua desconhecida, grava um marcador em `billing_subscription_tombstones` (migração `20261128220000`). O provisionamento do checkout público e o checkout autenticado respeitam o marcador: a assinatura nasce encerrada, não em teste.
- Checkout autenticado: a assinatura é lida na Stripe antes da trava; sob a trava só relê o banco e grava.
- Reserva atômica do evento: `webhook_events.claimed_at` (migração `20261128220000`). O evento é reservado com `INSERT ... ON CONFLICT` antes de aplicar; a entrega simultânea do mesmo evento recebe 409 `STRIPE_WEBHOOK_EVENT_IN_PROGRESS` (a Stripe reenvia; aí é duplicata). Falha 503 libera a reserva na hora; reserva de processo que caiu vence em 10 minutos.
- Cota: a reconfirmação forçada de recurso pronto exige a guarda `onlyIf`, que roda dentro da trava de armazenamento: arquivo excluído por uma requisição concorrente não volta para a conta (sem cota fantasma). Só reocupa quando a reserva foi devolvida. Se a reconfirmação falhar, além do log fica `storage_quota_reconcile_needed` em `billing_events` (só ids e código).
- Assinatura que some entre a primeira leitura e a trava fica registrada (`webhook_out_of_order_ignored`, `STRIPE_SUBSCRIPTION_VANISHED_UNDER_LOCK`).
- Aceite de convite: convite sem associação na empresa responde `TEAM_INVITATION_INVALID` (404); acesso à empresa revogado/desativado/suspenso responde `TEAM_INVITATION_COMPANY_ACCESS_REVOKED` (403); o resto segue `TEAM_INVITATION_MEMBERSHIP_UNAVAILABLE` (503).
- Uma só fábrica de billing por banco no processo (billing e provisionamento compartilham cliente, portão de travas e, sem banco, o repositório em memória).

### Acabamento da D6g (auditorias Codex, Qwen e DeepSeek da D6f)

- Reserva do evento com token (`webhook_events.claim_token`, migração `20261128240000`): concluir (`processed`/`failed`) e liberar conferem o token. Qualquer erro antes de concluir — inclusive ao gravar a conclusão — libera a reserva na hora (`finally`). Se a reserva venceu e outro processo retomou o evento, o processo lento não conclui de novo nem registra trilha: responde duplicata com `STRIPE_WEBHOOK_CLAIM_LOST`.
- id Stripe da assinatura já usado por outra empresa (índice `uq_subscriptions_stripe_subscription_id`, ou achado antes de gravar no provisionamento e no checkout autenticado): erro próprio 409 `BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT` em vez de 503. O webhook registra a falha (`webhook_failed`) no escopo de quem tentou — o tenant/empresa do metadata da sessão no checkout autenticado; `unknown` só no checkout público, que ainda não tem tenant — sem dados da outra empresa; a Stripe não fica reenviando.
- Checkout autenticado que chega com um id Stripe já gravado em outra empresa, fora de corrida (a assinatura já existe quando o evento é lido): nada muda e nenhum acesso é concedido (`processed: true`); a tentativa fica em `checkout_stripe_id_conflict` (`BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT`), no escopo de quem tentou, sem dados da outra empresa (F0-B7).
- Assinatura conhecida, `customer.subscription.updated` no mesmo segundo de um status já aplicado: vence o mais restritivo (escala `RESTRICTION` de `subscription-marker.ts`, a mesma do marcador); restrição igual aplica; encerrado não sai. O menos restritivo ignorado fica em `webhook_out_of_order_ignored` (`STRIPE_EVENT_TIED_LESS_RESTRICTIVE`) (F0-B7).
- Reconfirmação de cota barrada pela guarda `onlyIf` devolve `skipped: true` (nada confirmado), sem `plan_limit_reached`.
- Marcador com status que restringe o acesso: `past_due`, `unpaid`, `paused` e `incomplete` de assinatura ainda desconhecida também viram marcador (`billing_subscription_tombstones`); evento mais novo atualiza o marcador (`active`/`trialing` só atualizam um que já existe); encerrado não sai. Quem cria a assinatura (provisionamento, checkout autenticado) usa o mais recente entre o marcador (event.created) e a leitura da Stripe (instante da leitura), comparados no segundo; no empate, o mais restritivo. `last_stripe_event_at` nasce com o instante do marcador. `dz23_app` tem UPDATE só nas colunas do status do marcador, sob a mesma RLS pela chave.
- Reativação: o handler não tem mais tipo de sucesso (sempre 409/404) e o repositório perdeu o `exceptFromStatuses` que não tinha mais uso.

O seed usa somente env vars para product/price IDs e nunca imprime secrets. Execute somente depois da migration `20260703000000_billing_core.sql` estar aplicada.

## Endpoints

- `GET /api/billing/plans`
- `POST /api/billing/checkout/session`: só para contratar. Empresa com assinatura viva na Stripe recebe 409 `BILLING_SUBSCRIPTION_ALREADY_LIVE`: a troca é na mesma assinatura. Só um checkout por empresa pode ser pago: o anterior é encerrado na Stripe antes de abrir outro; já pago, 409 `BILLING_CHECKOUT_ALREADY_PAID`; sem resposta da Stripe, 503 `BILLING_CHECKOUT_NOT_CONFIRMED`.
- `POST /api/billing/portal/session`
- `GET /api/billing/subscriptions/plan-change`: plano que a Stripe cobra hoje, troca marcada, troca esperando pagamento e se dá para trocar agora.
- `POST /api/billing/subscriptions/plan-change/preview`: quanto paga agora e quanto passa a pagar (centavos, calculado pela Stripe) e o uso atual que não cabe no plano pedido. Não muda nada.
- `POST /api/billing/subscriptions/change-plan`: troca de plano ou de ciclo na mesma assinatura (R-SEG-21), pelo valor da prévia (`amountNowCents`, `prorationDate`; vale 30 minutos). Subir vale na hora e cobra a diferença: o plano novo só entra com a fatura paga; recusada, `payment_required` com o link. Descer (plano ou ciclo menor) vale no próximo período, sem devolução. No teste grátis vale na hora, sem cobrança. Repetir é seguro. Sem confirmação da Stripe, 503 `BILLING_PLAN_CHANGE_NOT_CONFIRMED` e nada muda aqui. As regras estão em `subscriptions/plan-change.policy.ts`.
- `POST /api/billing/subscriptions/plan-change/undo`: desiste da troca marcada ou da que espera pagamento.
- `POST /api/platform/webhooks/:id/retry` com o código do aviso (`evt_…`): a administração master libera de novo um checkout pago cujo acesso falhou. Confere o pagamento e a assinatura na Stripe e reprocessa uma vez só; o pedido fica na trilha (`payment_release_requested`).
- `POST /api/billing/reconcile` ("Conferir pagamento"): relê a assinatura na Stripe; sem assinatura, relê o último checkout e, se foi pago, libera o acesso. O worker `worker:contratos` faz o mesmo a cada hora, com `STRIPE_SECRET_KEY`, para checkout ou diferença sem conclusão nos últimos 3 dias e período terminado sem notícia (até 100 empresas por rodada).
- `GET /api/platform/unreleased-payments`: pagamentos sem acesso, por página, com o total. Sem prazo: saem ao liberar ou ao encerrar. Depois de 30 dias, quando a Stripe não mostra mais o aviso, liberar relê a sessão.
- `POST /api/platform/unreleased-payments/:id/close` com `{ outcome, reason }`: `refunded` (a Stripe confirma a devolução) ou `closed` (outro motivo). Recusa enquanto a assinatura ainda cobra, e também quando a Stripe não mostra mais o pagamento. Motivo, pessoa e hora ficam em `webhook_events` e na trilha, gravados na mesma transação: sem a trilha, nada é encerrado nem liberado.
- Devolução só da diferença de uma troca: o plano anterior volta e o acesso continua. Do mensal para o anual, volta ao mensal até o fim do mês já pago. Contestação ganha: o plano pago volta, a não ser que o dinheiro também tenha sido devolvido. Devolução parcial não encurta o tempo, mesmo que devolva quase tudo: para tirar o acesso, devolva o valor inteiro.
- O plano é calculado (R-SEG-22, `subscriptions/plan-entitlement.ts`) da assinatura, das faturas pagas, das devoluções e contestações de cada uma e do pedido da pessoa (`billing_plan_intents`). Avisos, botões e a rotina só pedem o recálculo; a ordem e a repetição não mudam o resultado. O pedido é gravado antes de falar com a Stripe e sai quando ela confirma; cancelar guarda a descida marcada, que volta se a pessoa retomar no portal; o que ficar pela metade entra na conferência do worker (`worker:contratos`), que reveza as empresas.
- Tempo pago (R-SEG-24): cada pagamento que vale é um trecho de tempo, e os trechos se somam, nunca se sobrepõem. Dinheiro pago e válido sempre vale tempo, pelo preço por dia do plano que ele paga (R-SEG-25): nunca zera por causa de outro pagamento, nem vale mais do que foi pago. Se o pagamento que virou crédito numa troca voltou para o cliente, o que sobrou compra a parte dele no plano novo, contada da troca. Com contestação aberta, o tempo do plano contestado fica suspenso e a empresa volta ao que ela já tinha pago; ganha, ele volta na hora: os dias usados em outro plano adiam o fim dele, e os ainda não usados viram tempo do plano de ciclo mais longo pelo valor, sem cobrança e sem devolução automática. Os dias em que a contestação deixou a pessoa sem nenhum plano pago também voltam para o fim, de `billing_payment_movements.opened_at` até a vitória, e a tela diz quantos; perdida, nada volta. Se dois avisos da mesma contestação se perderem, pode voltar também o tempo em que ela ainda tinha acesso, até a conferência diária. Isso vale também com a assinatura em atraso (a renovação que falhou, ou que ainda é rascunho, é dispensada) ou encerrada (nada é reaberto: o acesso segue até `subscriptions.paid_until`). Se a Stripe recusar a mudança, o acesso pago continua aqui, e a rotina tenta de novo uma vez por dia. Assinatura parada com tempo pago aparece no painel da administração (`paidTimeLeft` em `GET /api/platform/overview`).
- Com contestação aberta não se vende nem se renova semestral ou anual: 409 `BILLING_PLAN_CHANGE_DISPUTE_OPEN`; o mensal continua. Contratar de novo com tempo pago: 409 `BILLING_SUBSCRIPTION_PAID_TIME_LEFT`, com a data. `GET /api/billing/subscriptions/plan-change` traz `endsAt` (quando termina, ou até quando vale o tempo pago) e `notices` (frases prontas para mostrar). A troca já marcada para semestral ou anual espera a contestação terminar: vem em `scheduled` com `waitsDispute: true`, a renovação segue no plano atual, e desistir dela vale para sempre.
- Conferência diária parada: a rotina guarda em `billing_payment_checks` quando chegou a vez da empresa (`checked_at`) e quando a conferência terminou (`confirmed_at`). Passados 2 dias sem terminar, `GET /api/platform/overview` traz `paymentCheckDelay` (quantas empresas e desde quando), e a visão geral da administração mostra o alerta. Vale tanto para a rotina que não roda quanto para a Stripe que não responde.
- Uma empresa tem no máximo uma assinatura que cobra (R-SEG-25). Sem acesso por causa da contestação, a pessoa contrata um mensal: `subscribe` na mesma resposta diz o que a página Planos deixa contratar (`any`, `monthly` ou `null`: a troca é na atual). Enquanto isso só o mensal vale e só ele cobra. Contestação ganha: o plano longo volta, e a renovação do mensal para na mesma operação; se o mensal for de plano maior, ele vale até o fim do que foi pago, e depois o longo. Perdida: o longo acaba, e o mensal segue. A conta olha os pagamentos de todas as assinaturas da empresa, vivas ou não, menos a que a pessoa encerrou na hora. Quando o plano semestral ou anual renova, `renewal` diz quando e por quanto (preço de tabela, sem cupom), todos os dias até a data, com o `subscriptionId` que a tela usa para não renovar (`POST /api/billing/subscriptions/cancel` com `cancelAtPeriodEnd: true`). Se a Stripe não parar a renovação, o aviso responde 503, a tela diz que está em andamento, e a conferência diária refaz.
- Cancelar vale para a empresa (R-SEG-27): nenhuma assinatura dela volta a cobrar, mensal ou longa, viva ou suspensa, até a pessoa contratar de novo ou retomar no portal. O plano que volta depois da contestação volta sem renovar e vale até o fim do que foi pago. Se a Stripe não confirmar a parada da outra, 503 `BILLING_CANCEL_NOT_CONFIRMED`; repetir é seguro. Parada feita pelo servidor (`dz23RenewalStoppedAt`) não conta como cancelamento.
- Crédito que sobra: quando o que já estava pago passa do valor da troca, a prévia traz `creditLeftCents`. A Stripe credita o saldo do cliente (https://docs.stripe.com/revenue-recognition/examples/contra) e abate da próxima fatura, sem validade e sem devolver em dinheiro (https://docs.stripe.com/billing/customer/balance).
- "Conferir pagamento" e a rotina também perguntam à Stripe pelas devoluções e contestações das cobranças da empresa e aplicam as que não chegaram por aviso. Uma liberação que caiu no meio é assumida por outra tentativa depois de 1 minuto.
- Portal da Stripe: em Configurações > Portal do cliente, deixe a troca de plano DESLIGADA. A troca feita lá não passa pelas regras daqui. Em produção o servidor confere isso ao subir e registra `stripe_portal_plan_change_enabled`; `scripts/verificar-avisos-stripe.ts` reprova.
- Cupom criado no painel da Stripe: o crédito que o DZ23 calcula numa troca usa o que foi pago de verdade, e não o preço cheio.
- Avisos a ligar na Stripe: a lista é `STRIPE_WEBHOOK_EVENT_TYPES`; conferir com `scripts/verificar-avisos-stripe.ts`. `customer.subscription.pending_update_applied` e `…_expired` dizem que a troca que esperava pagamento entrou ou venceu.
- `POST /api/billing/subscriptions/cancel`: cancela primeiro na Stripe e só então grava aqui. `cancelAtPeriodEnd` (padrão `true`): para a cobrança e o acesso segue até `accessEndsAt`; `false`: encerra na hora. Sem confirmação da Stripe, 503 `BILLING_CANCEL_NOT_CONFIRMED` e nada muda; repetir é seguro. `accessEndsAt` só aparece quando a empresa tem acesso agora. Assinatura sem vínculo com a Stripe (cortesia, teste) mantém os dias que restam; na hora, ou sem dias restantes, encerra só aqui. A resposta traz `message`, a frase em português para a tela, a API e as IAs. Pagamento posterior não desfaz o cancelamento.
- `POST /api/billing/subscriptions/reactivate` (sempre 409 `BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT` desde a D6f; 404 se a assinatura não é da empresa)
- `POST /api/webhooks/stripe`

Rotas de gestao exigem JWT e permissao `billing:manage`. Webhooks de provedores
exigem assinatura valida do respectivo provedor.

## Seguranca

- Nenhum secret de pagamento e impresso ou persistido.
- Webhook Stripe usa HMAC SHA-256 com tolerancia temporal.
- Eventos duplicados sao detectados por identificador do provedor.
- Payload bruto nao e persistido; apenas hash.
- Feature flags sao administradas por backend service, sem decisoes hardcoded nos fluxos.

## Proximos blocos

1. Manter rotacao formal de secrets de pagamento antes de go-live publico.
2. Validar `npm run billing:plans:seed` apos qualquer mudanca de catalogo.
3. Rodar `npm run smoke:e2e:prod` para provar checkout real pelo frontend.
4. Monitorar webhooks Stripe (SaaS e Connect) e idempotencia em producao.
