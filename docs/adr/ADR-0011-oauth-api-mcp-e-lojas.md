# ADR-0011 — OAuth, API pública, MCP e lojas: servidor OAuth próprio, acesso delegado, webhooks de saída, pedido de loja, estoque publicado, repasse e limites

- **Status:** proposto (F7-A0, 22/12/2026). Vira "aceito" na tarefa H1 da F7, junto com a ADR-0010 (REQ-F7-069). A
  implementação é das tarefas A5, A6, B3, B4, B5, C2, C3, C6, D1, D2, D5, D6, E2, E5, F2, F4 e G2 da F7.
- **Base:** branch `dz23/f7-whatsapp-sofia-api-mcp`, HEAD `ee2212503` (F6, junção da onda 5; commit em que o plano leu "O
  que existe hoje"). As citações `arquivo:linha` marcadas "conferido" foram lidas nesse SHA por quem escreveu esta ADR; as
  demais são do plano.
- **Normas de referência:** GOAL V3.2 §13 ("Aceite"), §0, §4, §5 (princípios 3, 5, 6, 7, 9, 10, 11 e 12), §19, §24, §25 e
  §33; Plano Mestre V3.1 (linha F7, 398–408, 18.10, 18.16, 18.17); DEC-62, DEC-63, DEC-65, DEC-66, DEC-68; ADR-0001
  (dinheiro), ADR-0002 (datas), ADR-0003, ADR-0006, ADR-0007 (estoque), ADR-0009 (relatórios) e ADR-0010 (atendimento,
  Sofia e ações); plano da F7 (`planos/F7-plano-rascunho.md`) e `planos/F7-brief-comum.md`.
- **Requisitos:** REQ-F7-069 (esta ADR); REQ-F7-030 a 038 (API e webhooks); 039 a 048 (lojas); 049 a 055 (MCP); 059 e 060
  (aceite).
- **O que esta ADR é e não é.** Ela **não tem código nem poder próprio**: registra as decisões 8 a 16 e 19 do plano da F7, as
  regras do plano para acesso externo e lojas e as decisões do coordenador que as tocam. Nenhuma decisão foi acrescentada por
  quem a escreveu. Onde o plano se contradiz ou não decide, o ponto está na §6 e foi entregue ao coordenador. Pelo brief
  (`F7-brief-comum.md`, "Leia antes", item 4), decisão registrada do coordenador vale sobre o plano. As decisões **R-F7-01 a
  R-F7-12** estão em `estado/LEDGER.md` (linhas 838 a 849) e são incorporadas na §6; as de `estado/PENDENCIAS.md` (PEND-114 e
  PEND-116, linhas 174 e 175) estão na §7. Onde uma R-F7 contradiz o plano ou outra decisão, a §6.2 diz, sem acomodar.
- **Divisão com a ADR-0010.** Atendimento, Sofia e ações (decisões 1–7, 17, 18) estão na ADR-0010. A aprovação só por
  pessoa (ADR-0010, §4.2) vale também para o MCP e a API; esta ADR a cita, não a repete.

## 1. Contexto

O plano quer que lojas virtuais, sistemas de terceiros e assistentes de IA se conectem por caminhos oficiais que **nunca dão
mais acesso do que a pessoa tem**. Hoje (plano, "O que existe hoje", lido em `ee2212503`):

- **API pública:** chaves com ambiente, permissões, IP e trilha; **só `POST /api/sofia/message` aceita a chave**; não há API
  REST (`developer/*`, `public-developer.ts`).
- **Webhooks de saída:** assinados e protegidos contra rede interna, mas **só por teste manual**; nenhum evento real sai
  (`public-developer.ts:456`, citação do plano, não reconferida).
- **OAuth:** só como **cliente** (Google), em `integration-connections/integration-oauth.*`.
- **Marketplaces e MCP:** não existem.
- **Nota de venda pela internet:** sai "sem intermediador". Conferido em
  `backend/api/src/fiscal/providers/translation/nfe-view.ts:603`: `indIntermed: indPres === '9' ? '0' : null` (defeito D-8
  do plano).

Riscos do "Foco de revisão" do plano que esta ADR cobre: (2) duplicar venda, cobrança ou nota no pedido de loja; (4) acesso
ampliado por token, MCP ou chave de API. Os testes que o plano nomeia: B3 "quem perde o acesso perde o token na mesma hora",
C3 e F2 (matriz por empresa e unidade), C5 "token não aprova", B4 "o mesmo pedido avisado 3 vezes = 1 venda".

## 2. Como ler as decisões

Cada decisão traz **contexto**, **decidido**, **alternativa rejeitada**, **custo se estiver errada** e **como testar**. A
alternativa vem marcada: **[explícita]** = o plano a nomeia; **[deduzida]** = sai do motivo ou do custo escrito; **[não
registrada]** = o plano não diz. Dinheiro em centavos inteiros (`*Cents`), percentual em pontos-base (`*Bp`), quantidade em
milésimos (`*QtyMilli`) e valor decimal externo por `decimalToCents` (ADR-0001; regra das "Regras globais" do plano). Os
testes são os da seção RED da tarefa citada.

## 3. Decisões numeradas do plano

### 3.1 Decisão 8 — Token opaco com resumo no banco, não JWT

- **Contexto.** O MCP (versão 2026-07-28) exige OAuth 2.1 com RFC 9728 obrigatório, token preso ao recurso (RFC 8707), PKCE
  S256, `redirect_uri` exato, `iss` (RFC 9207) e renovação com rotação para cliente público (fonte na §5). O OAuth 2.1 ainda
  é **rascunho** (`draft-ietf-oauth-v2-1-18`, 11/12/2026) e o MCP cita a versão 13.
- **Decidido.** Servidor OAuth 2.1 próprio (`backend/api/src/oauth-server/`). Token **opaco**, com **só o SHA-256** de código e
  token no banco (`oauth_clients`, `oauth_grants`, `oauth_codes`, `oauth_tokens` com `family_id` e `oauth_audit_events` só
  inserção). **Acesso 15 min, renovação 30 dias com rotação, código 60 s** de uso único. Segundo uso do mesmo código revoga os
  tokens que ele gerou; reusar uma renovação antiga revoga a família inteira. PKCE só `S256` (`plain` ou ausência →
  `invalid_request`). `redirect_uri` exato, `resource` igual na troca e cliente igual, senão erro sem redirecionar. A busca
  pelo resumo, antes de saber a empresa, usa o mesmo padrão de contexto de `developer_api_keys`. O README da A5 lista as
  diferenças relevantes entre os rascunhos 13 e 18.
- **Alternativa rejeitada.** **[explícita]** JWT ("não JWT"): revogar precisa valer na hora.
- **Custo se estiver errada.** "Uma consulta por chamada." (Ver P11-02: a identidade delegada lê mais do que uma coisa por
  chamada.)
- **Como testar.** A5: PKCE do RFC 7636 (verificador `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` → desafio
  `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`, conferido por cálculo ao escrever esta ADR); código emitido às
  `2027-01-04T12:00:00Z`: às `12:00:59Z` troca, às `12:01:00Z` → `invalid_grant`; acesso vale até `12:15:00Z` e renovação
  até `2027-02-03T12:00:00Z` (30 dias, conferido); renovar troca os dois; `redirect_uri` com barra a mais, `resource`
  diferente ou cliente trocado → erro. Integração: 10 trocas simultâneas do mesmo código → 1 sucesso; nenhuma coluna guarda
  token em claro; empresa B não lê. B3: a pessoa perde `finance_receivables.view` → a próxima chamada com o mesmo token dá
  403; é desligada da empresa → 401.

### 3.2 Decisão 9 — Sem registro dinâmico de cliente: só CIMD e cliente cadastrado

- **Contexto.** A especificação do MCP prefere o documento de metadados do cliente (CIMD) e considera o registro dinâmico
  (RFC 7591) em desuso. O conector remoto do Claude "aceita CIMD e cliente próprio" (fontes na §5).
- **Decidido.** O cliente se identifica por **CIMD** (`client-metadata.ts`: HTTPS, buscado com `fetchPinnedPublicUrl` sem rede
  interna, tamanho e tempo limitados, `client_id` igual ao endereço do documento, `redirect_uris` exatos) ou é um **cliente
  cadastrado**. Não há registro dinâmico. O consentimento mostra o **domínio do redirect** e avisa mais quando é
  `localhost` (B3).
- **Alternativa rejeitada.** **[explícita]** Registro dinâmico: "está em desuso e abre cadastro anônimo".
- **Custo se estiver errada.** "Cliente antigo precisa ser cadastrado à mão."
- **Como testar.** A5 `oauth-client-metadata.test.ts`: CIMD em `http://`, `https://10.0.0.5/` ou com redirecionamento para
  rede interna → recusado sem chamada. D6: a tela de autorização mostra aplicativo, domínio de retorno, empresa e permissões
  em português, com "Permitir" e "Recusar" de mesmo peso, e aviso para `localhost`. G2 (jornada 4): conferir se cada
  cliente real aceita `localhost` e o cadastro de cliente usado; se um não aceitar, trocar por outro e registrar; sem isso,
  REQ-F7-054 fica `PARTIAL`.
- **Em aberto.** Ninguém tem a tarefa de cadastrar cliente "à mão" (P11-01) e o redirect exato × `localhost` (P11-03).

### 3.3 Decisão 10 — Um token = uma pessoa + uma empresa

- **Contexto.** A concessão (`oauth_grants`) liga pessoa, empresa, cliente, escopos e recurso. O MCP precisa de "contexto da
  conta, do papel e da empresa escolhida, fixado na autorização" (REQ-F7-050).
- **Decidido.** Cada token vale para **uma pessoa e uma empresa**; outra empresa, outra autorização. O token fica preso ao
  recurso: token do recurso `/mcp` não serve em `/api/v1` e o contrário. `resolveDelegatedPrincipal(token, resource)` resolve
  token → pessoa → vínculo e perfil **lidos agora** → `access = perfil ∩ escopos`, e marca `request.authKind = 'delegado'`.
  Token de sessão não serve na API nem no MCP, e o delegado não serve nas rotas da tela. O consentimento exige **sessão
  humana**, nunca token nem formulário sem proteção. `GET|DELETE /api/oauth/grants` lista e revoga.
- **Alternativa rejeitada.** **[deduzida]** Um token que valha para várias empresas da mesma pessoa.
- **Custo se estiver errada.** "Contador autoriza uma vez por empresa."
- **Como testar.** B3: token do recurso `/mcp` em `/api/v1` → 401; token da empresa A com `companyId` da B → 404; delegado em
  rota da tela → 401; consentimento sem sessão, por token ou sem proteção de formulário → recusado; falta de escopo → 403
  com `insufficient_scope` e o escopo necessário. F2: o resultado por API e MCP é **igual ou menor** que o da tela, para
  todos os atores (inclusive o contador de duas empresas).

### 3.4 Decisão 11 — A chave de API age com o acesso atual de quem a criou, cruzado com as permissões da chave

- **Contexto.** Hoje as chaves têm ambiente, permissões, IP e trilha, e só `POST /api/sofia/message` as aceita (§1).
- **Decidido.** `/api/v1/*` aceita token OAuth **ou** chave de API (C2). O acesso da chave é o **acesso atual** de quem a criou,
  lido a cada chamada, **cruzado** com as permissões da chave. Se a pessoa sai, a chave para. Chave `dz23_test_` só alcança
  uma empresa de teste marcada; a de produção nunca a alcança (sandbox).
- **Alternativa rejeitada.** **[deduzida]** Chave com o acesso fixado na criação (perfil guardado). O brief diz: "Nunca use
  perfil guardado no token. Falha ao ler o acesso = negado."
- **Custo se estiver errada.** "Se a pessoa sai, a chave para; a tela avisa antes."
- **Como testar.** C2 (`public-api-auth.test.ts`): chave de quem perdeu `sales.view` → 403; empresa B → 404; `dz23_test_`
  em empresa real → 403; vendedor "só os seus" vê só as dele. F2: matriz de atores × entradas (tela, OAuth, chave de API,
  MCP e Sofia).
- **Em aberto.** O aviso "antes" na tela, as chaves já existentes e a empresa de teste (P11-04, P11-05).

### 3.5 Decisão 12 — Eventos de saída nascem da trilha de auditoria

- **Contexto.** Os webhooks de saída hoje só saem por teste manual. Vendas, financeiro e estoque já gravam a trilha na mesma
  transação do fato.
- **Decidido.** Os eventos reais **nascem da trilha**, gravada na mesma transação do fato (B5). Tabelas `webhook_endpoints`,
  `webhook_events` (única por origem na trilha) e `webhook_deliveries` (única por evento + destino). A assinatura atual
  (`x-dz23-timestamp`, `x-dz23-signature`) é mantida, mais `x-dz23-event-id` e `x-dz23-delivery-id`; o id do evento está no
  corpo assinado; o portal explica a tolerância de 5 minutos. Corpo enxuto: tipo, id do registro, empresa, horário e versão,
  **sem dado pessoal nem valor**. Tentativas em 0, 1 min, 5 min, 15 min, 1 h, 6 h e 24 h **após a anterior** (7 no total; a
  última, 31 h 21 min depois da primeira); depois, "não entregue", com reenvio manual. Redirecionamento e rede interna
  bloqueados a cada tentativa. O leitor da trilha não pula registro de transação ainda aberta (técnica da emissão
  automática da F4). Os destinos antigos (`workspace_records`) são importados com o mesmo segredo; as rotas atuais
  continuam.
- **Alternativa rejeitada.** **[deduzida]** Cada serviço (vendas, financeiro, estoque) emitir o evento: "não mexe em vendas,
  financeiro nem estoque" é o motivo do plano.
- **Custo se estiver errada.** "Alguns segundos de atraso."
- **Como testar.** B5: segredo `whsec_teste_SINTETICO`, horário `2027-01-04T12:00:00.000Z` e corpo `{"id":"evt_1"}` →
  `sha256=720878941b794ac0050c32d4f5cf5783f2094e938457783ad9627e8de86c4323` (reproduzido ao escrever esta ADR assinando
  `horário.corpo`; o plano não escreve o texto assinado, P11-06); venda confirmada → 1 evento e 1 entrega por destino; 3
  rodadas → sem repetição; 2 workers juntos → 1 chamada; falha às `12:00:00Z` → próximas às `12:01:00Z` e `12:06:00Z`;
  transação aberta que confirma depois não é pulada; destino que passa a resolver para `10.0.0.5` → bloqueado. Soma das
  esperas: 1 + 5 + 15 + 60 + 360 + 1440 = 1881 min = 31 h 21 min (conferido). Integração com o worker como processo.
- **Em aberto.** Catálogo de eventos não listado e o texto assinado (P11-06).

### 3.6 Decisão 13 — Aviso de loja é só um sinal

- **Contexto.** Cada loja avisa de um jeito (fontes na §5): Shopify assina com `X-Shopify-Hmac-Sha256` (base64), exige resposta
  em até 5 s e repete até 8 vezes em 4 h mantendo `X-Shopify-Webhook-Id`; Nuvemshop assina com `x-linkedstore-hmac-sha256`,
  exige 3 s, tenta até 16 vezes em 48 h e pode avisar fora de ordem; Mercado Livre pede resposta em 500 ms e guarda os
  perdidos em `missed_feeds` por cerca de 2 dias; Hotmart usa `X-HOTMART-HOTTOK`. (Mercado Livre e Hotmart foram vistos só
  em trecho.)
- **Decidido.** O aviso **confere a assinatura** da loja, grava o sinal e responde; o job busca o pedido na consulta
  **autenticada** e só então cria a venda (B4). O dado nunca vem do corpo do aviso. A assinatura é conferida no corpo cru,
  em tempo constante (brief). Aviso repetido ou fora de ordem produz o mesmo resultado.
- **Alternativa rejeitada.** **[deduzida]** Confiar no corpo do aviso para criar a venda.
- **Custo se estiver errada.** "Uma chamada a mais."
- **Como testar.** B4 `marketplace-webhooks.test.ts`: assinatura errada → 401, nada gravado; o mesmo pedido avisado 3 vezes,
  2 ao mesmo tempo → 1 venda, 1 baixa de estoque, 1 título. E5: corpo `{"id":"evt_1"}` e segredo `segredo-app-SINTETICO` →
  `EC1iWjivrwxzOhg2pHkf2cDxT5sPtUSpXiB8x15FJHE=` (conferido por cálculo); o mesmo `X-Shopify-Webhook-Id` duas vezes → 1
  efeito; `HOTTOK` errado → 401. C6: assinatura da Nuvemshop conferida no corpo cru; aviso repetido ou fora de ordem → o
  mesmo resultado. F4: aviso de loja respondido em até 500 ms no percentil 95 na máquina de referência.
- **Em aberto.** Hotmart e as lojas sem informação de aviso (P11-07).

### 3.7 Decisão 14 — Pedido pago vira venda; não pago fica como pedido da loja

- **Contexto.** A venda existente é criada por `createConfirmedSaleInTransaction`; estoque, financeiro e comissão seguem o
  caminho normal. `sales_documents.origin` ganha `marketplace` (par em `SALES_ORIGINS`).
- **Decidido.** Pedido **pago** vira uma única venda, com a chave `loja:<id>:<pedido>`; **não pago** fica como pedido da loja.
  Estados: `recebido → aguardando_pagamento → importado | precisa_atencao → cancelado`. **Item sem correspondência** vai para
  "precisa de atenção", **sem criar produto**; a pessoa liga o produto uma vez (D5 sugere por SKU ou GTIN idênticos, e a
  pessoa confirma). Total da loja diferente da soma → atenção, sem venda. Cancelamento usa o cancelamento de venda existente;
  se já houver nota viva, vai para atenção, **nunca cancela a nota sozinho**. Até a D1 entrar, a nota de venda de
  marketplace responde `409 MARKETPLACE_INVOICE_NOT_READY`. Com a D1, a loja guarda `intermediaryKind` (`marketplace |
  plataforma_propria`), CNPJ do intermediador e identificador do vendedor, **informados na conexão, nunca preenchidos por
  nós**; marketplace → `indIntermed = 1` com os dados, loja própria → 0, faltou dado → `409
  MARKETPLACE_INTERMEDIARY_REQUIRED`. O defeito D-8 (§1) fecha aqui.
- **Alternativa rejeitada.** **[deduzida]** Criar a venda ao receber o aviso, sem esperar pagamento, ou criar produto
  automático para item sem par.
- **Custo se estiver errada.** "A pessoa liga o produto uma vez."
- **Como testar.** B4: pedido sintético 2 × `"49.90"`, frete `"15.00"`, desconto `"5.00"` → itens 9980, total **10980**
  (9980 + 1500 − 500); total diferente da soma → `precisa_atencao`, sem venda; "cancelado" chega antes de "pago" → termina
  cancelado, sem venda; item sem correspondência → atenção, e ligar o item e tentar de novo → 1 venda. D1: venda manual
  continua idêntica (notas de ouro da F4 não mudam); venda do Mercado Livre → 1 nota com CNPJ e identificador; sem CNPJ →
  409; Nuvemshop → 0; emitir duas vezes → 1 nota. G2 (jornada 3): pedido de R$ 109,80 → venda → nota com intermediador →
  repasse líquido de R$ 81,83.
- **Em aberto.** O que é "pago" em cada loja e de qual depósito baixa (P11-08).

### 3.8 Decisão 15 — Estoque publicado = disponível − reserva de segurança, para baixo, nunca negativo

- **Contexto.** O disponível do razão é `on_hand − reserved − blocked`, por depósito × lote, e lote vencido não é disponível
  (ADR-0007 §2.8). O plano dá a conta em milésimos.
- **Decidido.** A loja recebe `⌊(disponível − reserva de segurança) ÷ 1000⌋`, nunca abaixo de 0. O estoque é publicado **a
  cada movimento** e **reconferido de hora em hora**, guardando o último valor aceito; o pedido importado **reserva antes de
  publicar** (D5). O preço não é alterado na loja nesta fase.
- **Alternativa rejeitada.** **[deduzida]** Publicar o disponível inteiro.
- **Custo se estiver errada.** "Pode deixar de vender a última unidade."
- **Como testar.** D5 `marketplace-stock-publisher.test.ts`: físico 10000, reservado 2000, bloqueado 1000, vencido 0,
  segurança 2000 (milésimos) → publica **5** (10000 − 2000 − 1000 − 2000 = 5000); físico 10500 → **5** (5,5 para baixo);
  disponível menor que a segurança → 0. 429 → espera e continua do mesmo ponto; queda depois de a loja aceitar → a próxima
  rodada reconfere antes de repetir. Conferência diária: cenário limpo → 0 diferenças; venda apagada de propósito → acusa 1.
- **Em aberto.** Qual depósito ou unidade alimenta a loja e onde mora a reserva de segurança (P11-09).

### 3.9 Decisão 16 — Repasse da loja: venda pelo valor cheio; tarifa e frete são despesas na baixa

- **Contexto.** A loja repassa o valor líquido depois de descontar tarifa e frete. O plano deixa a validação contábil para o
  contador (PEND-112).
- **Decidido.** A venda fica pelo **valor cheio**; tarifa e frete são **despesas na baixa**, lançadas pelos serviços do razão e
  da tarifa que já existem. A categoria é escolhida pela empresa; sem ela, o sistema **para e pede**. Líquido informado
  diferente do calculado → atenção, sem baixa. A conferência diária **acusa e não corrige** pedidos × vendas, estoque
  publicado × disponível e repasse × baixas.
- **Alternativa rejeitada.** **[deduzida]** Registrar a venda pelo líquido recebido. A PEND-112 diz que o contador "pode pedir
  outro tratamento".
- **Custo se estiver errada.** "O contador pode pedir outro tratamento (PEND-112)."
- **Como testar.** D5 `marketplace-payouts.test.ts`: pedido de 10980, tarifa 1297, frete 1500 → líquido **8183**
  (10980 − 1297 − 1500, conferido); o mesmo repasse 3 vezes → 1 baixa; líquido informado diferente → atenção, sem baixa.
  `marketplace-reconciliation.test.ts`: cenário limpo → 0 diferenças; venda apagada → acusa 1.
- **Em aberto.** Categoria e leitura contábil (P11-10).

### 3.10 Decisão 19 — Limites próprios são configuração; os de terceiros vêm da resposta deles

- **Contexto.** O plano separa os limites do DZ23 (API, MCP, webhooks) dos limites impostos por terceiros (lojas, Meta). O
  brief proíbe copiar "limite, preço nem regra de blog ou de memória".
- **Decidido.** Limite **próprio** é **configuração**, com "valor inicial proposto" (PEND-114). Limite de **terceiro** vem da
  resposta dele (`Retry-After`, `expires_in`), nunca fixo no código; preço da Meta nunca fixo no código. API: limite por
  credencial e por empresa no Redis, com `429`, `Retry-After` e cabeçalhos de saldo; Redis fora → limite local **mais
  baixo**, nunca "sem limite"; o MCP usa o mesmo limite por token (C2, C3). `backoff` respeita `Retry-After` (30 s no teste)
  e nunca passa do teto (A6). Uma renovação por loja de cada vez, com `expires_in` da resposta (C6; 10800 ou 21600 no
  teste).
- **Alternativa rejeitada.** **[explícita pelo brief e pela linha "WhatsApp: cobrança"]** Copiar limite ou preço de fonte
  secundária; fixar preço no código.
- **Custo se estiver errada.** O plano não escreve custo; a PEND-114 diz "valores propostos em configuração".
- **Como testar.** C2 `public-api-rate-limit.test.ts`: com limite de 3 por minuto, a 4ª → 429 com espera; duas instâncias
  somam no mesmo limite; Redis fora → limite local. A6 `marketplace-backoff.test.ts`: `Retry-After` de 30 s respeitado,
  nunca acima do teto. C6: 5 renovações simultâneas → 1 chamada; `expires_in` vem da resposta. F4: Redis fora → limite local.
- **Em aberto.** O plano não traz os valores propostos (P11-11).

## 4. Regras do plano para acesso externo e lojas (não são decisões numeradas)

Vêm das "Regras globais", do brief e das tarefas citadas; entram porque as decisões 8–16 dependem delas.

### 4.1 Escopos em lista fechada; não existe escopo de aprovar (A5; REQ-F7-032)

Os nomes que já existem (`contacts:read`, `products:read`…) mais `balances:read`, `receivables:read`, `payables:read`,
`sales:read`, `sales:write`, `fiscal:read`, `inventory:read` e `actions:propose`. Cada escopo aponta para recursos e ações
do perfil. Teste A5 `public-scopes.test.ts`. A aprovação de ação nunca é feita por token (ADR-0010, §4.2).

### 4.2 API REST v1 (C2; REQ-F7-030, 033 a 035, 038)

Leitura de contatos, produtos, vendas, recebíveis, estoque, notas e relatórios; escrita de contatos, produtos e **orçamento
ou pedido** de venda. **Confirmar venda, cobrar, pagar e emitir nota não existem na API da F7.** Página por cursor (até 100),
dinheiro em `*_cents`, `Idempotency-Key` obrigatória em escrita, erro `{ code, message, request_id }`; uma quebra de contrato
vira `/api/v2` e a v1 é presa por arquivo de contrato gerado. Registro da chamada sem corpo nem dado pessoal. Testes: mesma
chave de idempotência com outro corpo → 409; contrato gravado muda → o teste falha.

### 4.3 Servidor MCP (C3, D2; REQ-F7-049 a 055)

`POST /mcp`, versão `2026-07-28`, **sem sessão e sem `initialize`**, atendendo clientes de 2025 pelo SDK; `GET` e `DELETE` →
405; `Origin` inválido → 403; `Mcp-Method`, `Mcp-Name` e `MCP-Protocol-Version` conferidos com o corpo (divergiu → 400 e
`-32020`). **Desligado por padrão** (`MCP_ENABLED=false`) e **ligado por empresa**. Ferramentas, todas só leitura e com a fonte
na resposta: `contexto_da_conta`, `saldo_das_contas`, `contas_a_receber`, `contas_a_pagar`, `vendas`, `notas_fiscais`,
`estoque`, `relatorios_disponiveis` e `relatorio`; `tools/list` mostra só o que o token e o perfil permitem, em ordem fixa e
`cacheScope: "private"`. Texto de cadastro ou cliente sai marcado como dado. 401 com `WWW-Authenticate` e endereço dos
metadados; 403 com o escopo que falta. Na D2, `propor_acao` (escopo `actions:propose`) devolve prévia, validade e **link para
aprovar no DZ23**; `consultar_acao` devolve o andamento; **não existe ferramenta de aprovar**. Dependência nova pela
junção: `@modelcontextprotocol/server` (2.6.0 ou a estável do dia). Testes C3, D2 e F2 nas listas das tarefas. A prova no
Claude.ai fica `BLOCKED_BY_EXTERNAL_DEPENDENCY` até haver endereço público (PEND-110); publicar em diretório é outra
autorização da dona.

### 4.4 Contrato e simulador das lojas; estado honesto (A6, C6, E5; REQ-F7-039, 040, 046, 060, 067)

`MarketplaceProvider` com `authorizeUrl`, `exchangeAuthorization`, `refreshAuthorization`, `verifyNotification`,
`listOrders(cursor)`, `getOrder`, `listListings`, `updateStock`, `updateOrderStatus`, `listPayouts` e `healthCheck`; erros
`not_attempted | rejected | rate_limited(retryAfterMs) | uncertain`. `capabilities.ts` registra por loja e função
`sim | nao_se_aplica | a_confirmar`, com endereço e data da fonte; a tela só oferece o que é `sim`, e função `a_confirmar` recusa
a chamada. `decimalToCents(value: string)`: `"199.9"` e `"199.90"` → 19990; `"0.07"` → 7; `"1.005"`, `"1e3"`, `"-1"` e `""` →
erro. As **sete lojas** (Mercado Livre, Shopee, Nuvemshop, Tray, Shopify, Loja Integrada e Hotmart) têm contrato e
simulador (porta 4700, R-F7-27; a 4690 é da maquininha); produção com simulador não sobe. Estado de capacidade: `CONNECTION_REQUIRED`, `CONNECTED`,
`DEGRADED`, `FAILED`; `OPERATIONAL` só com jornada real registrada. A Shopee entra só como esqueleto com tudo `a_confirmar`:
a documentação oficial não abriu e nada é copiado de terceiros (PEND-104). A prova real nas sete lojas fica
`BLOCKED_BY_EXTERNAL_DEPENDENCY` (PEND-103 a 109).

## 5. Fontes externas (conferidas pelo plano em 22/12/2026)

Data de leitura: **22/12/2026**, pelo plano; nada foi relido ao escrever esta ADR. "**Trecho**" = o site recusou a leitura
direta (403) e o plano só viu o trecho da página oficial na busca. Onde o plano abrevia o endereço (`…`), o prefixo foi
completado a partir da linha anterior; **conferir** antes de citar em código. O implementador reabre a fonte no início da
tarefa e anota a data no README.

| Assunto | O que vale hoje (segundo o plano) | Endereço | Como o plano a viu |
|---|---|---|---|
| MCP: versão | 2026-07-28: sem sessão e sem `initialize`; `server/discover` obrigatório; `Mcp-Method`, `Mcp-Name` e `MCP-Protocol-Version` conferidos com o corpo (divergiu → 400, `-32020`); GET e DELETE → 405; `Origin` inválido → 403; `resultType`, `ttlMs` e `cacheScope` nas respostas | modelcontextprotocol.io/specification/2026-07-28/changelog e `/basic/transports/streamable-http` (prefixo completado) | Aberta |
| MCP: autorização | OAuth 2.1; RFC 9728 obrigatório; RFC 8707; PKCE S256; redirect exato; `iss` (RFC 9207); renovação com rotação para cliente público; CIMD preferido e registro dinâmico (RFC 7591) em desuso; tela mostra o domínio do redirect | modelcontextprotocol.io/specification/2026-07-28/basic/authorization e `/authorization/security-considerations` (caminho do segundo completado a partir do plano) | Aberta |
| OAuth 2.1 | Ainda **rascunho**: `draft-ietf-oauth-v2-1-18`, 11/12/2026; o MCP cita a versão 13 | datatracker.ietf.org/doc/draft-ietf-oauth-v2-1 | Aberta |
| SDK do MCP | `@modelcontextprotocol/server` **2.6.0**, 17/12/2026, Node ≥ 20, `zod ^4.2.0` (o projeto usa 4.6.7) | registry.npmjs.org/@modelcontextprotocol/server; ts.sdk.modelcontextprotocol.io/v2 | Aberta |
| Claude | Conector remoto exige endereço público em HTTPS na porta 443; aceita CIMD e cliente próprio | support.claude.com/en/articles/11175166 | Aberta |
| Shopify | Assinatura `X-Shopify-Hmac-Sha256` (base64); resposta em até 5 s; 8 tentativas em 4 h; repetição mantém `X-Shopify-Webhook-Id`. Versão da API: a busca mostra 2026-10 e já 2027-01 | shopify.dev/docs/apps/build/webhooks/subscribe/https | Aberta (avisos); **Trecho** (versão da API) |
| Nuvemshop | Assinatura `x-linkedstore-hmac-sha256`; resposta em 3 s; até 16 tentativas em 48 h; aviso fora de ordem; avisos LGPD obrigatórios. Limite padrão 40 com vazão de 2/s | tiendanube.github.io/api-documentation/resources/webhook | Aberta (avisos); **Trecho** (limite) |
| Mercado Livre | Renovação do token de uso único; `offline_access`; responder em 500 ms; perdidos em `missed_feeds` por cerca de 2 dias. A duração do token aparece com 3 h e 6 h | developers.mercadolivre.com.br (autenticação e notificações; o plano não dá o caminho) | **Trecho** |
| Hotmart | OAuth `client_credentials`; sandbox com credencial própria; aviso 2.0.0 com `X-HOTMART-HOTTOK` | developers.hotmart.com/docs/en/start/app-auth e `/2.0.0/webhook/purchase-webhook` (prefixo completado) | **Trecho** |
| Tray | `consumer_key` e `consumer_secret` dados pela área de parcerias; `code` por loja; token com data de validade na resposta; **avisos e limites: a página não informa** | partners.tray.com.br/loja-de-aplicativos/autorizacao-e-autenticacao/chaves-de-acesso | Aberta (sem avisos nem limites) |
| Loja Integrada | A referência cita autenticação, limite, avisos, pedidos, produtos e estoque; **o detalhe não abriu** | api-docs.lojaintegrada.com.br | Aberta só no resumo |
| Shopee | **Não foi possível abrir** a documentação oficial; só há fonte de terceiros, que o plano **não usa** | open.shopee.com | Inacessível |
| NT 2020.006 e contrato v2 do open_notas_br (intermediador) | Ainda **não lidos**; a D1 manda ler antes de implementar | — | **Não lida** |

## 6. Pontos decididos e pontos em aberto

Achados na leitura cruzada do plano, do brief, da `estado/PENDENCIAS.md`, da RTM e do código em `ee2212503`. O coordenador
decidiu parte deles em `estado/LEDGER.md` (linhas 838 a 849, **R-F7-01 a R-F7-12**, 22/12/2026). Esta ADR **registra** essas
decisões; onde uma decisão mexe em algo que o plano diz de outro jeito, está na §6.2 e **não foi acomodada**. Gravidade:
ALTO = pode impedir o aceite; MÉDIO = precisa de decisão antes da tarefa; BAIXO = redação ou detalhe.

### 6.1 Decididos (R-F7)

| Ponto | Decisão do coordenador | Ref. | Teste que prova |
|---|---|---|---|
| P11-11 | Limites iniciais, em configuração por plano: API 60 chamadas/min por chave e 300/min por empresa; MCP 60/min por token; escrita 20/min por chave. Confirmar na F4 (carga). A PEND-114 dizia "valem os limites propostos", mas o plano não propunha nenhum: erro do coordenador, corrigido. | R-F7-02 | C2 `public-api-rate-limit.test.ts`: **caso novo** com os valores padrão (a 61ª chamada da chave em 1 minuto → 429; a 301ª da empresa; a 21ª escrita; MCP a 61ª por token), além do caso de 3 por minuto que o plano já traz; F4 `f7-carga.integration.test.ts` confirma. |
| P11-01 | A B3 cria o cadastro manual de cliente OAuth, só por dono e administrador, com trilha; a D6 faz a tela. | R-F7-06 | B3 `oauth-server-routes.test.ts`: **caso novo** (dono e administrador cadastram; outro perfil → 403 antes do corpo; trilha gravada); D6 `ConnectedAppsPanel.test.tsx` (tela). |
| P11-04 | Migrações `20270101001500` (C2, idempotência da API), `001600` (C3, MCP ligado por empresa, desligado por padrão) e `001700` (D6, empresa de teste). FIX a partir de `001800`. | R-F7-07 | `f7-api-v1-migration.test.ts`, `f7-mcp-migration.test.ts` e `f7-empresa-teste-migration.test.ts` (**nomes propostos**: o plano não os tem), cada um com RLS, `DELETE` → `42501` e `up → down → up`; C3 `f7-mcp-isolamento.integration.test.ts` (MCP desligado por padrão). |
| P11-02, P11-13 (a, c), P11-06 (texto assinado) | São 20 decisões; o prefixo `WHATSAPP_` entra na lista de erros; o custo da decisão 8 inclui a leitura de vínculo e perfil; a assinatura do webhook de saída é sobre `horário.corpo` e fica documentada. | R-F7-12 | B5 `integration-event-delivery.test.ts` (vetor `sha256=72087894…4323`, que só bate assinando `horário.corpo`, conferido); F4 mede o custo por chamada; varredura de prefixos de erro: **teste novo** (o plano não tem). |
| P11-07 (HOTTOK) | O `HOTTOK` é comparado em tempo constante e nunca basta: o dado sempre vem da consulta autenticada (decisão 13). | R-F7-11 | E5 `marketplace-hotmart.contract.test.ts` (`HOTTOK` errado → 401; **caso novo**: `HOTTOK` certo e consulta que devolve outro valor → vale a consulta); B4 `marketplace-webhooks.test.ts`. |

### 6.2 Contradições novas criadas pelas decisões (não acomodadas)

| ID | Decisão | Contradição ou lacuna que ela abre | Encaminhamento |
|---|---|---|---|
| N11-01 | R-F7-07 | (a) O plano diz que "a ordem do número segue a ordem das ondas": C2 e C3 são da onda 3 e ficam com `001500` e `001600`, acima de D1 a E4 (`001000` a `001400`, ondas 4 e 5); D6 (onda 4) fica com `001700`. (b) A sandbox da C2 (`dz23_test_` em empresa real → 403) precisa da "empresa de teste marcada", cuja migração é da D6, **uma onda depois**: a C2 não prova isso sozinha. (c) As listas "Arquivos" de C2, C3 e D6 não têm migração, `down/` nem teste de migração, nem as junções `FORWARD_MIGRATIONS`/`ci.yml`. (d) A D6 é tarefa de telas em sonnet e passa a ter migração, que o plano reserva a opus. (e) O plano diz FIX "`001500` em diante": passa a `001800`. | Coordenador: reordenar (ex.: a marca de empresa de teste junto da C2) ou aceitar a quebra de ordem, e atualizar as listas de arquivos e o modelo da D6. |
| N11-02 | R-F7-02 | (a) A `estado/PENDENCIAS.md` (linha 174) ainda diz "valem os limites propostos no plano"; a R-F7-02 corrige, mas esse texto não foi atualizado (fora do que me cabe). (b) O MCP tem 60/min por token e a API 300/min por empresa: o plano não diz se chamadas do MCP contam no limite da empresa, nem o que é "chave" para token OAuth na API (por token? por cliente?). (c) Continuam fora da configuração as esperas do webhook de saída (B5) e o teto do `backoff` (A6), que a decisão 19 chama de "limites próprios". | Coordenador. |
| N11-03 | R-F7-06 | As listas da B3 e da D6 não têm arquivo para o cadastro (serviço de administração de clientes, tela, testes); a B3 só tem `consent.service.ts`, `metadata.ts` e plugins. "Administrador" não é um recurso de acesso nomeado no plano. Cliente cadastrado à mão define o `redirect_uris` e o aviso do consentimento mostra só o domínio: falta dizer se o cadastro valida o endereço como a CIMD (`fetchPinnedPublicUrl`, HTTPS). | Coordenador: acrescentar os arquivos e o acesso exigido. |
| N11-04 | R-F7-11 | A decisão supõe consulta autenticada de pedido na Hotmart, que o plano não confirmou (a fonte foi vista só em trecho). Sem ela, a compra da Hotmart não pode ser importada pela regra, e a função ficaria `a_confirmar` e recusada. | Coordenador/E5: confirmar na fonte oficial; se não houver, decidir. |

### 6.3 Continuam em aberto

| ID | Tipo | Gravidade | O que falta decidir | Prova |
|---|---|---|---|---|
| P11-03 | Lacuna | MÉDIO | `redirect_uris` exatos × `localhost` com porta que muda; o plano só pede aviso extra e manda a G2 conferir os clientes. | plano, decisão 9, B3, A5, G2 |
| P11-05 | Lacuna | MÉDIO | Decisão 11: (a) a "tela avisa antes" que a chave para quando a pessoa sai: nenhuma tarefa de tela cobre; (b) chave já existente: quem vale como "quem a criou" e o que ocorre se já saiu; (c) acesso do criador da chave de sandbox à empresa de teste; (d) valor de `authKind` para chave de API. | plano, decisão 11, C2, D6, B3 |
| P11-06 (catálogo) | Lacuna | MÉDIO | Lista de eventos do `event-catalog.ts` (só "venda confirmada" aparece); "alguns segundos de atraso" sem valor nem teste; a leitura da trilha depende de cada módulo gravar o fato. | plano, decisão 12, B5 |
| P11-07 (resto) | Lacuna | MÉDIO | Tray, Loja Integrada e Shopee sem avisos nem limites lidos; "responder em 500 ms" (ML, F4) × Shopify 5 s e Nuvemshop 3 s: a F4 testa um só alvo. | plano, decisão 13, E5, F4, §5 |
| P11-08 | Lacuna | MÉDIO | O que é "pago" em cada loja; de qual depósito baixa o estoque da venda criada. | plano, decisão 14, B4 |
| P11-09 | Lacuna | MÉDIO | Qual depósito ou unidade alimenta a loja (a ADR-0007 mede o disponível por depósito × lote) e onde fica configurada a reserva de segurança. | plano, decisão 15, D5; ADR-0007 §2.8 |
| P11-10 | Lacuna | BAIXO | Categoria de tarifa e frete (lista ou padrão); a conta de 8183 só fecha se a loja descontar o frete do repasse (PEND-112); faturamento "sem frete" (ADR-0009) × venda da loja pelo valor cheio. | plano, decisão 16, D5 |
| P11-12 | Lacuna | BAIXO | Teste "método desconhecido → 404 e `-32601`" sem apoio na tabela de fontes; versão da API da Shopify não escolhida; SDK "2.6.0 ou a estável do dia"; lista inicial de `a_confirmar` da A6 não inclui o que foi visto só em trecho. | plano, C3, E5, A6, §5 |
| P11-13 (b) | Forma | BAIXO | Erros do ponto de troca OAuth (`invalid_grant`, `invalid_request`, `insufficient_scope`) seguem o RFC, não o prefixo `OAUTH_*`; o plano não diz que é exceção. | plano, A5, B3 |

## 7. Pendências e decisões do coordenador que tocam esta ADR

| Pendência | Assunto | Estado (`estado/PENDENCIAS.md`, 22/12/2026) |
|---|---|---|
| PEND-103 a 109 | Mercado Livre, Shopee, Nuvemshop, Tray, Shopify, Loja Integrada e Hotmart: contas, aplicativos, chaves e lojas de teste | abertas; prova real em cada loja (REQ-F7-040) |
| PEND-104 | Shopee: conta de desenvolvedor, que também dá acesso à documentação | aberta; REQ-F7-040 e o adaptador |
| PEND-110 | Endereço público em HTTPS para o MCP e autorização para ligar ao Claude.ai; publicar em diretório é outra autorização | aberta; REQ-F7-055 |
| PEND-112 | Contador: tarifa e repasse de loja; quando há intermediador na nota | aberta; valores conferidos só por nós |
| PEND-114 | Limites próprios da API e do MCP por plano | **decidida pelo coordenador em autonomia**: "valem os limites propostos no plano, em configuração"; a R-F7-02 do LEDGER corrige: o plano não propunha valor e os limites são os da §6.1 (a linha da PENDENCIAS ainda tem o texto antigo, N11-02); a dona pode mudar |
| PEND-116 | Ratificar as decisões 1–20 | **decidida pelo coordenador em autonomia**: "decisões 1 a 20 do plano ratificadas" |

Não viram `PASS` nesta fase sem a dona (plano, "Cobertura do GOAL §13"): REQ-F7-040 e REQ-F7-055.

## 8. Consequências

- O acesso externo (API, MCP, chave) é sempre o da pessoa, lido na hora; o token não guarda perfil e revogar vale já.
- Não há registro dinâmico de cliente; o cadastro manual de cliente ainda precisa de dono (P11-01).
- Eventos de saída saem da trilha, com entrega única por evento e destino e tentativas espaçadas.
- O pedido de loja vira uma venda uma única vez; o estoque publicado nunca passa do disponível menos a segurança; o repasse
  baixa pelo valor cheio com tarifa e frete como despesa.
- Os pontos P11-01 (ALTO) e P11-11 (contradição com a PEND-114) precisam de decisão do coordenador antes da B3 (onda 2) e
  da C2 (onda 3), respectivamente.

## 9. Testes que provam esta ADR

A5: `oauth-pkce.test.ts`, `oauth-client-metadata.test.ts`, `oauth-server-service.test.ts`, `public-scopes.test.ts`,
`f7-oauth-servidor-migration.test.ts`, `f7-oauth-servidor.integration.test.ts`. A6: `marketplace-decimal-money.test.ts`,
`marketplace-backoff.test.ts`, `marketplace-capabilities.test.ts`, `marketplace-simulador.contract.test.ts`. B3:
`oauth-server-routes.test.ts`, `delegated-principal.test.ts`, `f7-identidade-delegada.integration.test.ts`. B4:
`marketplace-order-mapper.test.ts`, `marketplace-order-intake.test.ts`, `marketplace-webhooks.test.ts`,
`f7-lojas-migration.test.ts`, `f7-lojas-pedidos.integration.test.ts`. B5: `integration-event-catalog.test.ts`,
`integration-event-delivery.test.ts`, `developer-webhook-delivery.test.ts`, `f7-webhooks-saida.integration.test.ts`. C2:
`public-api-auth.test.ts`, `public-api-rate-limit.test.ts`, `public-api-routes.test.ts`, `public-api-contract.test.ts`,
`f7-api-v1.integration.test.ts`. C3: `mcp-http-guard.test.ts`, `mcp-tools.test.ts`, `mcp-protocol.contract.test.ts`,
`f7-mcp-isolamento.integration.test.ts`. C6 e E5: os `marketplace-*.contract.test.ts` e `marketplace-token-refresh.test.ts`.
D1: `marketplace-intermediary.test.ts`, `f7-nota-intermediador.test.ts`. D2: `mcp-action-tools.test.ts`,
`f7-mcp-acoes.integration.test.ts`. D5: `marketplace-stock-publisher.test.ts`, `marketplace-listing-sync.test.ts`,
`marketplace-payouts.test.ts`, `marketplace-reconciliation.test.ts`. F2: `f7-matriz-acesso.test.ts`,
`f7-isolamento-inquilino.integration.test.ts`, `f7-isolamento-unidade.integration.test.ts`. F4:
`f7-carga.integration.test.ts`, `f7-queda-processos.integration.test.ts`, `f7-producao-recusa-simulador.test.ts`. G2:
`e2e/f7-oauth-e-mcp.spec.ts`, `e2e/f7-loja-pedido-repasse.spec.ts`, `e2e/f7-api-webhooks.spec.ts`. Esta ADR não tem código: o
estado dela na RTM (REQ-F7-069) só muda na H1.

## 10. Lista de verificação: decisões do plano nesta ADR

| Decisão do plano | Onde está |
|---|---|
| 8. Token opaco com resumo no banco, não JWT | §3.1 |
| 9. Sem registro dinâmico de cliente | §3.2 |
| 10. Um token = uma pessoa + uma empresa | §3.3 |
| 11. Chave de API age com o acesso atual de quem a criou | §3.4 |
| 12. Eventos de saída nascem da trilha de auditoria | §3.5 |
| 13. Aviso de loja é só um sinal | §3.6 |
| 14. Pedido pago vira venda; não pago fica como pedido da loja | §3.7 |
| 15. Estoque publicado = disponível − reserva de segurança | §3.8 |
| 16. Repasse da loja pelo valor cheio | §3.9 |
| 19. Limites próprios são configuração | §3.10 |
| 1 a 7, 17 e 18 | ADR-0010 |
| 20. Dois documentos de decisão | ADR-0010 e esta ADR |

## 11. Histórico

- **22/12/2026 — F7-A0.** Proposta escrita a partir do plano da F7 e do brief, com as citações de código conferidas em
  `ee2212503`, os vetores numéricos do plano recalculados (PKCE, assinaturas, datas e somas) e os pontos P11-01 a P11-13
  encaminhados ao coordenador.
- **22/12/2026 — F7-JUNCAO-W1.** A5 e A6 juntas. Decisões do coordenador posteriores a esta proposta, que valem acima dela (texto em
  `estado/LEDGER.md`): R-F7-13 e 18 (migrações e cadastro manual), R-F7-23 (`http://localhost` com porta livre, na B3; fecha a P11-03),
  R-F7-24 (limpeza de código e token), R-F7-27 (porta 4700), R-F7-28 (Hotmart tem consulta autenticada; fecha a N11-04), R-F7-29 e 30
  (aviso sem identificador e renovação incerta) e R-F7-31 (Mercado Livre). O segundo uso do mesmo código só derruba os tokens se o
  pedido repetido for válido (OAuth 2.1, §7.5.3); a §3.1 dizia apenas "segundo uso".
