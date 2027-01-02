# ADR-0007 — Estoque e custo: razão único, quantidade, custo médio, devolução, depósito, lote e travas

- **Status:** aceito (decisão do coordenador R-J3-01, 21/12/2026; proposta em F5-A2, 13/12/2026). A implementação é das tarefas A5 (matemática), B1 (migração), B2 (serviço do
  razão), B3–B8, C2–C5, D3, E3 e H1 da F5.
- **Base:** branch `dz23/f5-compras-estoque-pdv-os`, HEAD `218b3349` (último commit da F4). Citações `arquivo:linha`
  conferidas nesse SHA.
- **Normas de referência:** GOAL V3.2 §11 (Estoque; "sem saldo negativo silencioso"), §5 princípios 9, 11 e 12; Plano
  Mestre V3.1 §4.1 itens 11 e 14 (nada de last-write-wins em saldo), §18.9 (escala por grandeza), §18.10 (disputa por
  estoque/saldo); plano da F5 (`planos/2026-12-13-F5-compras-estoque-pdv-os-agenda.md`), decisões 1–8, 19 e 20, riscos 1
  e 2; ADR-0001 (dinheiro), ADR-0002 (datas), ADR-0003 (`AccountingEvent`), ADR-0005 (estabelecimento).
- **Requisitos:** REQ-F5-115, REQ-F5-026, REQ-F5-036.
- **Resolve:** ADR-0001 **L-07**, parte "custo unitário com mais de 2 casas" (`docs/adr/ADR-0001-dinheiro.md:129`).
- **Versão do contrato:** `inventory-ledger:v1`.

## 1. Contexto

O estoque de hoje guarda **só quantidade**, sem custo, e tem mais de um caminho de escrita:

- **Saldo da empresa** em `public.inventory_item_stock` (`20261202002600_f2_corte_recursos_legados.sql:183-206`):
  `stock numeric(15,3)` com `CHECK (stock >= 0)` (`:201`), um por item ou variação. Um gatilho adiado
  (`enforce_inventory_item_stock_ledger`, `:228-253`) recusa no commit a mudança de saldo sem um movimento da mesma
  transação com `previous_stock`/`resulting_stock` iguais (`PRODUCT_STOCK_LEDGER_REQUIRED`).
- **Saldo da unidade de negócio** em `public.inventory_stock_balances` (baseline `20261128100000_baseline_dz23_v1.sql:2622-2632`,
  chave `(tenant_id, company_id, business_unit_id, product_id)` em `:4039`), **sem** gatilho de razão.
- **Movimentos** em `public.inventory_stock_movements` (baseline `:2637-2661`): tipos `entry, output, adjustment,
  pos_sale, pos_reversal` (`:2655`), quantidade **com sinal**, quantidade zero só em `adjustment` (`:2654`), unidade
  opcional com os dois saldos da unidade obrigatórios juntos (`:2660`). Índice único de efeito por **produto**
  (`uq_inventory_stock_movement_effect_product`, `:5248`). O papel `dz23_app` tem `UPDATE` e `DELETE` na tabela
  (`:6645`): o "só-inserção" hoje é costume, não regra do banco.
- **Serviço** `backend/api/src/inventory/inventory-stock.service.ts`: venda do PDV (`decrementForPosSale`, `:69-105`),
  estorno (`reversePosSale`, `:111-131`), movimento manual (`recordManualMovement`, `:133-192`). Trava o saldo da empresa
  por `product_id` crescente (`lockStock`, `:347-374`), quantidade em `Number` com `toFixed(3)` (`normalizeQuantity`,
  `:541-543`), preço conferido com `Math.round(unitPrice * 100)` (`:389`), lista ordenada só por `created_at`
  (`:213`), mensagens em inglês (`:86-88`, `:152`, `:166`, `:171`). O PDV baixa **só** o saldo da empresa: não toca
  `inventory_stock_balances`.
- **Outro caminho de escrita:** a importação de produtos da NF-e da F2-I2 (`backend/api/src/fiscal-focus/drizzle-fiscal-product-import.repository.ts:73-101`)
  grava movimento `entry` e o saldo da unidade, **sem** atualizar `inventory_item_stock` (o "saldo anterior" é o
  `resulting_stock` do último movimento, `:103-113`).
- **Custo:** só `catalog_items.cost_price numeric(14,2)` editável à mão (`20261202000500_f2_catalogo.sql:96`; variação
  em `:158`). Não há custo médio, valor de estoque, depósito, lote, reserva nem bloqueio.
- **Dinheiro e arredondamento:** uma regra só, NBR 5891, em `divideRoundHalfEven` (`backend/shared/src/rounding.ts:28`);
  rateio pelo maior resto em `allocateProportionally` (`backend/shared/src/money.ts:170`). A ADR-0001 deixou aberto o
  custo unitário com mais de 2 casas (L-07).

A F5 liga compra, venda, PDV, OS, inventário, produção e transferência ao estoque **com custo**. Sem uma regra única,
cada tarefa inventaria a sua conta de custo, a sua ordem de travas e o seu jeito de devolver — exatamente os riscos 1 e 2
do plano. Esta ADR fixa as regras antes de qualquer tabela.

## 2. Decisões

Cada item traz **decisão**, **motivo**, **alternativa rejeitada**, **custo se estiver errado** e **como testar**.

### 2.1 Razão único

- **Decisão.** O razão de estoque é a tabela que já existe, `public.inventory_stock_movements`, **ampliada** (B1). Um
  único serviço grava movimento e saldos: `backend/api/src/inventory/ledger/stock-ledger.service.ts` pela porta
  `StockLedgerPort.post(tx, scope, actorId, requests)` (B2). Compra, venda, PDV, OS, inventário, produção, transferência
  e abertura entram por ela; ninguém faz `UPDATE` em saldo ou valor por fora.
  - **Colunas novas:** `location_id` (depósito), `lot_id`, `value_cents bigint NOT NULL DEFAULT 0` (com sinal),
    `previous_value_cents`, `resulting_value_cents` (valor da **empresa** antes e depois), `origin_kind`, `origin_id`,
    `origin_line_id`, `reverses_movement_id` (estorno **total**, FK para a própria tabela, único),
    `returned_movement_id` (devolução **parcial**, FK para a própria tabela, **não** único — ver §2.5 e §6, achado P-03),
    `fingerprint` (SHA-256, §2.10). Mapa entre a coluna e o pedido da porta (B2): `reverses_movement_id` (coluna) ↔
    `reversesMovementId` (pedido); `returned_movement_id` (coluna) ↔ `returnsMovementId` (pedido) — os nomes diferem
    de propósito (a coluna diz "esta linha devolve aquela"; o pedido diz "devolve o movimento X") e a B2 faz a tradução
    num lugar só. `quantity` continua **com sinal** e `previous_stock`/`resulting_stock` continuam
    sendo os da empresa (o gatilho da F2 segue valendo).
  - **Tipos (17 = `CHECK` da B1 = `StockMovementKind` da B2):** os 5 atuais (`entry`, `output`, `adjustment`,
    `pos_sale`, `pos_reversal`) mais `purchase_receipt`, `purchase_return`, `sale_output`, `sale_reversal`,
    `transfer_out`, `transfer_in`, `count_adjustment`, `production_consume`, `production_output`,
    `service_order_consume`, `service_order_reversal`, `opening_balance`.
  - **Sentido por tipo** (na porta a quantidade é sempre `> 0`; o sinal gravado vem do tipo):

    | Sentido | Tipos | Valor gravado |
    |---|---|---|
    | entra (+) | `purchase_receipt`, `production_output`, `opening_balance`, `entry`, `transfer_in` | informado (compra, abertura, entrada manual); somado (produção, §2.9); copiado da saída pareada (transferência) |
    | sai (−) | `sale_output`, `pos_sale`, `service_order_consume`, `production_consume`, `transfer_out`, `output` | calculado pelo custo médio (§2.3) |
    | sai (−) pelo custo de uma entrada | `purchase_return` | calculado da entrada original, limitado ao valor em estoque (§2.5) |
    | volta (+) pelo valor de uma saída | `sale_reversal`, `pos_reversal`, `service_order_reversal` | valor exato da saída original (total) ou proporcional (parcial) (§2.5) |
    | os dois | `adjustment`, `count_adjustment` (sem vínculo) | falta sai pelo custo médio; sobra entra pelo custo médio (§2.6) |
    | os dois, pelo valor da original | `adjustment` com `reverses_movement_id` (estorno manual de `entry`, `output` ou `adjustment`, §2.5 (4)) | estorno de saída volta pelo valor exato da saída; estorno de entrada sai pelo valor da entrada limitado ao valor em estoque (regra 3 da §2.5), com a diferença na trilha — **nunca** pelo custo médio |

  - **Só-inserção:** gatilho que recusa `UPDATE` e `DELETE` (`inventory_reject_mutation` ou `fin_reject_mutation`) e
    `REVOKE UPDATE, DELETE` do `dz23_app` (B1). Correção é sempre um movimento novo vinculado (estorno ou devolução).
  - **Quem é "caminho novo":** movimento com `location_id IS NOT NULL`. Até a L1, movimento sem depósito é "legado",
    aceito como hoje e fora da conferência de valor (§2.12). A L1 fecha a porta (gatilho recusa movimento novo sem
    depósito).
- **Motivo.** Preserva o histórico e o gatilho da F2 sem migração destrutiva (decisão 1 do plano); um ponto de escrita é
  o que torna "valor do estoque = Σ razão" verificável.
- **Alternativa rejeitada.** Tabela nova `inventory_ledger_v2` com cópia do histórico: duplicaria o gatilho e deixaria
  dois razões convivendo até a L1, com risco de escrita nos dois.
- **Custo se estiver errado.** As três projeções de saldo (empresa, unidade, depósito × lote) podem divergir do razão.
  Mitigação: gatilhos adiados (B1), teste de integração e a rotina `conferencia-estoque` que degrada a saúde (§2.12).
- **Como testar.** B1: `it('effect_key repetido é recusado pelo banco')`, `it('estorno do mesmo movimento duas vezes é
  recusado pelo banco')`, `it('saldo do depósito sem movimento na transação é recusado no commit')`,
  `it('stock_value_cents divergente do movimento é recusado no commit')`, integração "razão recusa `UPDATE`/`DELETE`",
  `it('movimento legado sem depósito continua aceito até o corte')`.

### 2.2 Quantidade

- **Decisão.** 3 casas decimais. Banco: `numeric(15,3)` (como hoje). TypeScript: **inteiro de milésimos** (`*QtyMilli`),
  inteiro seguro e `>= 0`, por `backend/shared/src/quantity.ts` (A5): **dois leitores de texto** (decisão R-F5-07,
  FIX-F5-O0) — `parseQuantity` para o texto **digitado na tela** (só vírgula decimal; ponto em qualquer forma, como
  `1.500` ou `1.5`, é recusado com "use vírgula para decimais", porque `1.500` é ambíguo entre mil e quinhentos e
  um e meio; mais de 3 casas → erro, nunca arredonda calado) e `parseQuantityMachine` para **XML, CSV e API** (só ponto
  decimal, sem separador de milhar, até 4 casas na entrada, conferindo que nada se perde ao converter para milésimos:
  `'1.5000'` → 1500, `'1.2345'` → erro de precisão); quem lê `qCom` da NF-e (C2/C3) usa o de máquina. Depois,
  `numericToQtyMilli` (texto do banco, sem `Number(numeric)`),
  `quantityToDecimalString` (para gravar), `multiplyQty(qtyMilli, factor4)` (quantidade × fator com 4 casas, NBR 5891 em
  3 casas). O maior valor de `numeric(15,3)` (999.999.999.999,999) cabe em milésimos abaixo de 2⁵³: a conversão é exata.
  - **Kit e ficha técnica** (`catalog_kit_components.quantity numeric(14,4)`; ficha da B6 com 4 casas): consumo =
    `multiplyQty(qtdVendidaOuProduzida, fator4)`, arredondado **por componente e por operação** pela NBR 5891. O resto do
    arredondamento **não é gravado em coluna**: é reprodutível a partir da origem (quantidade da linha × fator da versão
    vigente da ficha ou do kit), que o movimento referencia por `origin_kind/origin_id/origin_line_id`. Componente que
    arredonda para 0,000 não gera movimento (nada físico sai em 3 casas) e a B2 grava trilha
    `inventory.component.rounded_to_zero` com kit, componente e quantidade exata.
  - **Unidade de compra** (C2/C3): "CX com 12" vira quantidade de estoque por `multiplyQty(qtdComprada, 120000)`; o
    **valor** da linha não depende da conversão (é o total da linha, §2.3).
- **Motivo.** É a escala do banco e cobre grama em kg (decisão 2). Inteiro evita `0,1 + 0,2`.
- **Alternativa rejeitada.** 4 casas em todo o estoque: obrigaria migrar todas as colunas `numeric(15,3)` e o gatilho da
  F2, sem ramo do seed que precise.
- **Custo se estiver errado.** Unidade menor que 0,001 não é representável; componente muito pequeno (fator < 0,0005)
  vendido de um em um nunca baixa. O primeiro ramo que precisar exige migração de escala.
- **Como testar.** A5: `parseQuantity('1,5') === 1500`, `parseQuantity('0,0005')` lança, `numericToQtyMilli('15.250') ===
  15250`, `multiplyQty(1000, 3333) === 333`, `multiplyQty(1500, 3333) === 500`; B2: `it('kit baixa os componentes com
  quantidade 4 casas arredondada')`; B2 integração: `it('12,345 volta do numeric como 12345 milésimos …')`.

### 2.3 Custo médio ponderado móvel por empresa e produto, guardado como valor total

- **Decisão.** O custo é **por empresa e produto** (item ou variação). A posição é `{ qtyMilli, valueCents }` em
  `inventory_item_stock.stock` + `inventory_item_stock.stock_value_cents bigint NOT NULL DEFAULT 0 CHECK (>= 0)` (B1).
  Depósito, lote e unidade **não** têm custo próprio: transferência não muda custo.
  - **Entrada:** `valor += valorEntrada; qtd += qtdEntrada`.
  - **Saída:** `valorSaída = (qtdSaída == qtd) ? valor : divideRoundHalfEven(valor × qtdSaída, qtd)`;
    `valor −= valorSaída; qtd −= qtdSaída`. A multiplicação é em `BigInt` dentro de `divideRoundHalfEven`
    (`rounding.ts:28`); nenhum `float`.
  - **Custo unitário exibido** = `valor / qtd` com 4 casas, NBR 5891, **só na tela e nas prévias**
    (`averageUnitCostDisplay`: `divideRoundHalfEven(valueCents × 100000, qtyMilli)` → `"11.0000"`; sem saldo → `"0.0000"`).
    **Nunca é gravado como fonte** e nunca entra numa conta. O "último custo de compra" da C4
    (`catalog_items.last_purchase_cost_cents`) é exibição.
  - **Quem vê custo** (decisão R-F5-08, FIX-F5-O0; regra para B2, F2 e toda tela/rota que devolve estoque): custo médio,
    valor do estoque, valor de movimento e último custo de compra aparecem **só** para quem tem `inventory.edit`,
    `purchases.view` ou leitura do financeiro (`finance_payables.view`, `finance_receivables.view` ou
    `bank_accounts.view`). Quem tem só `inventory.view` (vendedor, técnico, operador de caixa) vê **quantidade**
    (saldo, disponível, reservado, lote, validade), nunca custo: o servidor omite os campos de valor na resposta (não é a
    tela que esconde) e a prévia mostra "custo: sem permissão" no lugar. **R-F5-20 (F5-J2E):** concessão "só os seus"
    (`own_only`) da leitura do financeiro não conta — `finance_payables.view`, `finance_receivables.view` e
    `bank_accounts.view` só dão custo sem "só os seus"; por isso o vendedor pronto (`finance_receivables.view` "só os seus")
    não vê custo no estoque nem no catálogo.
  - **Valor de uma linha de compra** = custo de aquisição da linha (`allocatePurchaseCosts`, A5; composição na decisão 6
    do plano, PEND-78) calculado sobre `vProd` (total da linha), **nunca** `vUnCom × qCom` (o unitário do XML pode ter 10
    casas).
- **Prova de que a soma fecha.** Seja `V` o valor da posição e `Q` a quantidade. (a) Toda operação soma a `V` exatamente o
  valor do seu movimento (entrada `+v`, saída `−valorSaída`), então `V = Σ value_cents` do razão desde a abertura.
  (b) Numa saída com `q < Q`, `V·q/Q < V`; como `V` é inteiro, o arredondamento (para baixo ou para cima) dá
  `0 ≤ valorSaída ≤ V`, então `V` nunca fica negativo. (c) A saída com `q = Q` leva `V` inteiro, então `Q = 0 ⇒ V = 0`:
  o centavo nunca fica órfão. (d) O erro de arredondamento de cada saída é de no máximo meio centavo e é absorvido pela
  saída que zera. As devoluções (§2.5) também respeitam (a)–(c): (a) vale porque cada devolução entra com o valor do
  seu movimento; o valor que volta de uma saída fica entre 0 e o valor dela, porque cada parte é limitada ao que ainda não
  voltou (teto da §2.5 (2)) e a parte que completa leva exatamente o resto (≥ 0) — então Σ partes = valor da saída e a
  devolução total de tudo devolve o estoque à posição anterior à saída; a devolução de compra é limitada ao valor da
  posição e, se zera a quantidade, leva o valor inteiro, mantendo (b) e (c).
- **Motivo.** É o método da Conta Azul e da maioria das PMEs, aceito pelo fisco; guardar o **valor total** evita custo
  unitário com casas infinitas (1000 / 3) e o centavo órfão (decisão 3).
- **Alternativa rejeitada.** (1) Custo unitário gravado com N casas: perde centavo a cada saída e nunca fecha com o
  valor; (2) PEPS/FIFO por camadas: exige guardar camadas e complica devolução e transferência, sem pedido no GOAL;
  (3) custo por depósito ou por unidade: transferência mudaria o custo e o CMV dependeria de onde a mercadoria estava.
- **Custo se estiver errado.** Empresa com filiais no Lucro Real pode precisar de custo por estabelecimento → PEND-79
  (contador). Trocar depois = nova coluna de escopo do custo e reabertura por estabelecimento; o razão por movimento já
  guarda depósito (→ unidade), então a reconstrução é possível.
- **Como testar.** A5: os 12 casos (§2.4) por `it.each` e `inventory-math.property.test.ts` (500 sequências: `valor ≥ 0`,
  `qtd ≥ 0`, `qtd == 0 ⇒ valor == 0`, `valor == Σ valores`); B2: `it('saída de venda leva o custo médio NBR 5891 e a
  saída que zera leva o resto')`, `propriedade: 500 sequências aleatórias mantêm valor = Σ razão`.

### 2.4 Tabela de 12 casos (valores fechados à mão; a A5 transforma em teste)

Produto P, empresa A. Valores em centavos; quantidades com 3 casas. "Valor da última operação" é o `value_cents` com
sinal do movimento.

| # | Sequência | Conta | Saldo final (qtd / valor) | Valor da última operação |
|---|---|---|---|---|
| 1 | entra 10,000 a R$ 100,00 | 0 + 10000 | 10,000 / 10000 | +10000 |
| 2 | (1) + entra 10,000 a R$ 120,00 | 10000 + 12000 | 20,000 / 22000 | +12000 |
| 3 | (2) + sai 5,000 | 22000 × 5 / 20 = 5500 (exato) | 15,000 / 16500 | −5500 |
| 4 | (3) + estorno da saída (3) | valor exato da saída original | 20,000 / 22000 | +5500 |
| 5 | entra 3,000 a R$ 10,00; sai 1,000 | 1000 × 1 / 3 = 333,33… → 333 | 2,000 / 667 | −333 |
| 6 | (5) + sai 2,000 (zera) | qtd = saldo → leva o resto | 0,000 / 0 | −667 |
| 7 | entra 3,000 a R$ 10,00; sai 1,500 | 1000 × 1,5 / 3 = 500 (exato) | 1,500 / 500 | −500 |
| 8 | entra 0,005 a R$ 0,01; sai 0,001 | 1 × 0,001 / 0,005 = 0,2 → 0 | 0,004 / 1 | 0 |
| 9 | (2) + devolução de compra de 5,000 da entrada de R$ 120,00 | 12000 × 5 / 10 = 6000 ≤ 22000 (sem diferença de custo) | 15,000 / 16000 | −6000 |
| 10 | (3) + devolução parcial de venda de 2,000 da saída (3) | 5500 × 2 / 5 = 2200 | 17,000 / 18700 | +2200 |
| 11 | transferência de 5,000 do depósito D1 para D2 depois de (2) | saída 22000 × 5 / 20 = 5500; entrada pareada +5500 | 20,000 / 22000 (empresa) | 0 líquido (−5500 / +5500) |
| 12 | ajuste de inventário: contado 18,000 com (2) | falta 2,000: 22000 × 2 / 20 = 2200 | 18,000 / 19800 | −2200 |

Observações: no caso 9 o custo médio exibido passa de `11.0000` para `10.6667` (a devolução sai pelo custo da entrada,
não pelo médio — é a decisão 4). No caso 8 a saída tem valor 0 e o centavo fica com as 0,004 restantes até a saída que
zerar. No caso 11 a empresa não muda; D1 perde 5,000 e D2 ganha 5,000 em quantidade.

### 2.5 Estorno e devolução

- **Decisão.**
  1. **Estorno total de uma saída** (cancelar a venda, o PDV ou o consumo da OS): movimento do tipo de volta
     (`sale_output → sale_reversal`, `pos_sale → pos_reversal`, `service_order_consume → service_order_reversal`) com
     `reverses_movement_id` = saída original e `value_cents = −value_cents da original` (valor exato, caso 4). Se já houve
     devoluções parciais dessa saída, o estorno total devolve **só o que falta**: quantidade = original − Σ devolvido e
     valor = original − Σ devolvido (a última parte leva o resto). `UNIQUE (tenant_id, company_id, reverses_movement_id)`:
     estorno uma vez só. Se as devoluções parciais **já somam** a quantidade original (nada falta voltar), o estorno total
     é recusado com `409 INVENTORY_MOVEMENT_FULLY_RETURNED` ("Esta saída já voltou por inteiro pelas devoluções; não há
     o que estornar.") e nada é gravado — não existe estorno de quantidade zero (FIX-F5-O0).
  2. **Devolução parcial de venda (ou de peça da OS):** mesmo tipo de volta, com `returned_movement_id` = saída original
     (repetível) e valor `proportionalValue(valorSaída, qtdSaída, qtdDevolvida, jáDevolvidoQtd, jáDevolvidoValor)` (A5):
     `divideRoundHalfEven(valorSaída × qtdDevolvida, qtdSaída)` e **a parte que completa a quantidade leva o resto**
     (três devoluções de 1,000 de uma saída de 3,000 por R$ 10,00 = 333 + 333 + 334). **Teto por parte:** cada parte
     que não completa a quantidade vale `min(divideRoundHalfEven(valorSaída × qtdDevolvida, qtdSaída), valorSaída −
     jáDevolvidoValor)` — nunca mais do que o valor que ainda não voltou. Sem o teto, a fórmula aplicada parte a parte
     pode passar do original: saída de 0,007 por 5 centavos devolvida de 0,001 em 0,001 daria 1 centavo por parte (5/7 =
     0,71… → 1): as seis primeiras somariam 6 e a sétima ficaria com 5 − 6 = −1. Com o teto: `[1, 1, 1, 1, 1, 0, 0]`, soma 5, nenhuma parte negativa; no caso
     comum (333 + 333 + 334) o resultado é o mesmo. Σ devolvido nunca passa do original em valor, e quantidade acima do
     original é recusada (`INVENTORY_RETURN_EXCEEDS_ORIGINAL`). O "já devolvido" é lido **depois** das travas (§2.9), somando os
     movimentos com `returned_movement_id` ou `reverses_movement_id` = original.
  3. **Devolução de compra** (`purchase_return`, C5): `returned_movement_id` = entrada original (`purchase_receipt`);
     valor desejado = `proportionalValue` da entrada (caso 9). Valor efetivo (`applyValuedOutflow`, A5):
     se `qtdDevolvida == qtd da empresa` → leva **todo** o valor da posição; senão → `min(desejado, valor da posição)`.
     `cost_difference_cents = desejado − efetivo` (com sinal) vai para `purchase_return_lines` (C5) e para o evento
     `inventory.purchase_return.posted` (H1); **não** é linha do razão (o razão continua = valor do estoque). A
     quantidade devolvida precisa estar **disponível** (§2.8): mercadoria que já saiu não se devolve (409
     `INVENTORY_INSUFFICIENT_STOCK`).
  4. **Estorno de entrada manual** (`entry`) ou de saída manual (`output`, `adjustment`) pela rota
     `POST /api/inventory/v2/movements/:id/reverse` (B2, `inventory.approve`, prévia e `previewHash`): movimento
     `adjustment` com `reverses_movement_id`; o de saída volta pelo valor exato; o de entrada segue a regra 3 (limitado ao
     valor em estoque, com diferença registrada na trilha `inventory.movement.reverse`).
  5. **Não se estornam por movimento:** `opening_balance`, `transfer_*`, `count_adjustment`, `production_*`,
     `purchase_receipt` (corrige-se pelo documento: nova contagem, transferência inversa, devolução de compra) e
     movimento que já é estorno ou devolução (`INVENTORY_MOVEMENT_NOT_REVERSIBLE`, 409). **Produção se estorna pelo
     documento de origem, nunca pela rota genérica** (R-F5-17, F5-B6): o estorno da ordem de produção concluída é um
     `adjustment` com `reverses_movement_id` de cada `production_consume`/`production_output` dela, não legado e com a MESMA
     origem (`origin_kind`/`origin_id`) da original (`DOCUMENT_REVERSIBLE_KINDS` no razão), numa chamada só: o acabado sai pelo
     valor da entrada limitado ao valor em estoque (regra 3, diferença fora do razão) e cada componente volta pelo valor exato
     do consumo; uma vez só (`reverses_movement_id` único). A rota `POST /api/inventory/v2/movements/:id/reverse` continua
     recusando `production_*` (409).
  6. **Quem calcula:** o razão. O chamador manda `reversesMovementId` **ou** `returnsMovementId` (nunca os dois) e
     **nunca** manda `valueCents` em saída, estorno ou devolução.
- **Motivo.** Devolver pelo valor da saída deixa o valor do estoque idêntico ao de antes do erro (decisão 4); devolver
  compra pelo custo da entrada tira do estoque o que entrou por ela. O limite ao valor da posição mantém `V ≥ 0`.
- **Alternativa rejeitada.** "Custo médio do dia" na devolução: o valor do estoque depois de vender e cancelar não
  voltaria ao de antes, e o CMV estornado diferiria do lançado.
- **Custo se estiver errado.** Alguns contadores preferem o custo médio do dia → PEND-79. Trocar = mudar só o cálculo
  do valor nas regras 1–3 (o vínculo com a original continua útil).
- **Como testar.** B2: `it('cancelar a venda devolve o valor exato da saída')`, `it('estorno de estorno é recusado')`;
  A5: `proportionalValue` (333 + 333 + 334), `applyValuedOutflow` (diferença de custo); B8: `it('cancelar a venda estorna
  pelo valor exato')`; C5: `it('devolução de 5,000 da entrada de R$ 120,00 sai por 6000')`, `it('três devoluções parciais
  somam o valor da entrada')`, "valor da posição menor que o desejado: sai o valor da posição e registra a diferença de
  custo" e "quantidade que já saiu → 409 INVENTORY_INSUFFICIENT_STOCK".

### 2.6 Entrada sem custo, sobra e abertura do legado

- **Decisão.**
  1. **Entrada com custo zero ou desconhecido** é permitida com `value_cents = 0` e marca
     `inventory_item_stock.cost_unknown = true`. A marca **sai na primeira entrada com valor > 0** (compra, produção,
     entrada manual). Não há reavaliação automática: as unidades sem custo entram na média com valor 0 (a média cai) —
     nenhuma rotina muda valor sozinha. A tela mostra "custo desconhecido — lance uma entrada com custo" (F2) e o relatório
     de abertura lista o produto. **Correção pela pessoa**, antes da primeira compra: saída manual das unidades sem custo
     (sai por 0, a média é 0) e entrada manual com o custo certo.
  2. **Sobra** (`adjustment`/`count_adjustment` positivo) entra pela quantidade × custo médio da **última posição não
     zerada** do produto, numa fórmula só: `valorSobra = divideRoundHalfEven(valorRef × qtdSobra, qtdRef)` (NBR 5891).
     Posição de referência: a atual, se `qtd > 0`; com saldo zero, a do movimento mais recente do caminho novo com
     `resulting_stock > 0` (`resulting_value_cents` / `resulting_stock`, `ORDER BY created_at DESC, id DESC`). Vale também
     quando a sobra é **maior** que o saldo (é multiplicação pelo custo médio, não saída: não há limite ao saldo). Se o
     produto **nunca** teve posição não zerada, valor 0 e `cost_unknown = true`. Exemplos: posição 20,000 / 22000 e sobra
     30,000 → 22000 × 30 / 20 = 33000; posição 3,000 / 1000 e sobra 1,000 → 333,33… → 333; saldo zero com última posição
     2,000 / 667 e sobra 1,000 → 333,5 → 334 (empate exato: 333 é ímpar, vai para o par 334). A função é da B5 (§5).
     Falta sai pelo custo médio (caso 12).
  3. **Abertura do legado** (backfill da B1): um movimento `opening_balance` por produto e depósito com saldo > 0.
     Valor = `estoque × cost_price × 100` arredondado **pela NBR 5891** (`cost_price` da variação, senão do item); o
     Postgres `round(numeric)` arredonda o empate **para longe do zero** e **não serve**: a migração usa uma função
     `dz23_private` de meio-par (ou o cálculo sai do SQL). `cost_price` nulo **ou zero** → valor 0 e `cost_unknown`
     (o legado nunca exigiu custo; zero real é raro e a pessoa confirma com uma entrada). Exemplo da B1: 12,345 × R$ 9,99 =
     12332,655 centavos → 12333.
  4. **Distribuição da abertura entre depósitos** (o saldo da **empresa** é a autoridade, porque é o único com gatilho
     de razão desde a F2): para cada produto, se Σ saldos das unidades ≤ saldo da empresa, cada unidade vai para o
     depósito da unidade e o que sobra da empresa vai para o "Depósito principal" (sem unidade); se Σ unidades > empresa
     (acontece: o PDV baixa só a empresa, §1), **todo** o saldo da empresa vai para o "Depósito principal", os depósitos
     das unidades abrem zerados para esse produto e o produto entra em `legacy_migration_reports` com os dois números.
     Nada é ajustado em silêncio: mover para a unidade é uma transferência comum, auditada. O valor de abertura é da
     empresa; se o produto abre em mais de um depósito, o valor é repartido entre os movimentos `opening_balance` por
     `allocateProportionally` sobre as quantidades (a soma fecha com o valor da empresa).
- **Motivo.** Bloquear entrada sem custo travaria a migração do legado; reavaliar sozinho violaria a regra 6 (nada ajusta
  estoque por conta própria).
- **Alternativa rejeitada.** Reavaliar automaticamente as unidades sem custo pelo custo da primeira compra: muda valor de
  estoque sem pessoa, sem prévia e sem movimento de quantidade.
- **Custo se estiver errado.** CMV subavaliado enquanto houver unidades sem custo misturadas na média. Visível (marca,
  relatório, tela) e corrigível pela pessoa.
- **Como testar.** B1: `it('valor de abertura = estoque × custo do catálogo, em centavos, NBR 5891')`, `it('produto sem
  custo entra com valor 0 e cost_unknown no relatório')`, `it('backfill copia o saldo da unidade para o depósito da
  unidade e o resto para o principal')` e o caso "Σ unidades > empresa → tudo no principal e relatório"; B5: `it('ajuste
  de sobra entra pelo custo médio atual com motivo')` e o caso "sobra com saldo zero".

### 2.7 Depósito, unidade e lote

- **Decisão.**
  - **Depósito** (`inventory_locations`, B1) pertence a **uma** unidade de negócio ou a nenhuma (`business_unit_id` nulo
    = "Depósito principal" da empresa). A unidade de um depósito **não muda** depois do primeiro movimento, e depósito
    com saldo não se desativa (`409 INVENTORY_LOCATION_HAS_STOCK`). Um depósito "padrão de venda" por
    `(empresa, unidade)`, inclusive a unidade nula (índice parcial). PDV, OS e Vendas usam o padrão da unidade da venda
    (sem unidade → o da empresa); sem padrão → `409 INVENTORY_DEFAULT_LOCATION_MISSING` (decisões 8 e 20).
  - **Saldo da unidade** (`inventory_stock_balances`) = Σ `on_hand` dos depósitos dessa unidade. **Saldo da empresa** =
    Σ `on_hand` de **todos** os depósitos (com e sem unidade).
  - **Lote** (`inventory_lots`, tabela da B1): só para produto com `catalog_items.tracks_lots = true`. Saldo por depósito × lote
    em `inventory_location_balances` (`lot_id` nulo para quem não controla lote; `UNIQUE NULLS NOT DISTINCT`). Entrada de
    produto com lote exige `lotId` (lote existente) **ou** `newLot` (lote novo, criado ou obtido pelo próprio `post` em
    T2 por `inventory/ledger/lot-upsert.ts`, da B2; §2.9); sem nenhum dos dois → `422 INVENTORY_LOT_REQUIRED`. Ninguém
    cria lote por fora do razão. Saída sem lote informado → **FEFO dentro do `post`**,
    depois das travas (§2.9): o razão trava todas as linhas `(depósito, produto)` e reparte por `pickFefo`
    (`inventory/ledger/fefo.ts`, da B2; a B3 consome; vence
    primeiro sai primeiro; sem validade por último; vencido nunca sai por venda, `409 INVENTORY_LOT_EXPIRED`; a data de
    hoje é a data de negócio injetada, sem `new Date()` solto). Quando o FEFO reparte um pedido em `k` lotes, cada
    movimento recebe `effect_key = <effectKey>#<n>` (n = 1…k na ordem do FEFO) e o mesmo `fingerprint` do pedido.
  - **Custo** continua da empresa (§2.3): o lote não tem custo próprio.
- **Motivo.** GOAL "saldo por tenant/company/businessUnit/product" e o FEFO resolvido sob trava não pede prévia que fica
  velha a cada venda.
- **Alternativa rejeitada.** Depósito compartilhado entre unidades (quebraria "unidade = Σ depósitos"); FEFO escolhido
  fora da transação (lote escolhido podia esgotar antes do commit, gerando 409 em loja movimentada).
- **Custo se estiver errado.** Depósito compartilhado exige transferência entre unidades; custo por lote (rastreio de
  custo de um lote específico) não existe → seria uma camada nova.
- **Como testar.** B1: `it('backfill cria Depósito principal por empresa e um por unidade, todos padrão de venda')`,
  `it('recusa segundo depósito padrão de venda na mesma unidade')`; B3: `it('FEFO tira do lote que vence primeiro e
  reparte entre dois lotes')`, `it('lote vencido não sai por venda')`, `it('lote sem validade sai por último')`.

### 2.8 Disponível, reserva e bloqueio

- **Decisão.** Por depósito × lote: **disponível = `on_hand − reserved − blocked`** (`CHECK (reserved + blocked <=
  on_hand)` no banco, B1).
  - **Reserva** (`inventory_reservations`, B1/B4) tem dono (`venda`, `ordem_servico`, `manual`), linha do dono e validade.
    Para o próprio dono, a reserva dele conta como disponível. **Consumir** é feito **pelo razão, dentro do `post`**,
    pelo campo `consumeReservation` do pedido de saída: reserva travada em T2 e, depois de T3–T5, marcada `consumida` com
    `reserved` baixado **antes** da saída. Motivo: baixar `reserved` mexe na linha depósito × lote (T5); uma chamada de
    consumo antes do `post` travaria T5 antes de T3 (§2.9). **Criar e liberar/expirar** reserva continuam no serviço de
    reservas (B4: T2 → depósitos `FOR SHARE` → **T3 COMPARTILHADA** (`FOR KEY SHARE`) → T5, sem T4 e sem mudar T3 —
    R-F5-13; rotina `reservas-expiradas`, relógio injetado); não existe
    `ReservationPort.consume`.
  - **Bloqueio** (`inventory_blocks`) reduz o disponível com motivo, quem e quando; liberar é linha nova com
    `released_at` (`inventory.approve`). **Saída nunca consome quantidade bloqueada**; descartar mercadoria bloqueada =
    liberar e lançar o ajuste na mesma operação, com motivo.
  - **Lote vencido** não é disponível para venda, OS nem transferência para venda; ajuste e descarte podem tirá-lo.
- **Motivo.** O disponível é o que pode sair sem prometer a mesma unidade duas vezes (Plano §18.10).
- **Alternativa rejeitada.** Reserva só lógica (sem coluna no saldo): o disponível exigiria somar reservas a cada saída,
  fora da linha travada.
- **Custo se estiver errado.** Reserva esquecida trava venda até expirar; mitigado pela validade e pela rotina.
- **Como testar.** B2: `it('reserva de outro dono reduz o disponível; a do próprio não')`, saída com
  `consumeReservation` deixa `reserved` e `on_hand` coerentes e a reserva `consumida`, na mesma chamada; B4:
  `it('reservar mais que o disponível → 409 INVENTORY_INSUFFICIENT_STOCK')`, `it('bloqueio reduz o disponível e venda do
  bloqueado → 409')`, reservar/liberar travam a reserva, T3 compartilhada e depois a linha do depósito × lote (sem T4 e
  sem mudar T3, R-F5-13); a corrida reserva × saída não dá impasse (`f5-transferencias.integration.test.ts`).

### 2.9 Ordem fixa de travas e "preparar fora, conferir dentro"

- **Decisão.** Toda transação que mexe em estoque trava nesta ordem, **sempre**:

  | Ordem | O que trava | Ordenação dentro do grupo |
  |---|---|---|
  | T1 | **Documento de origem** da operação (o que a rota recebe pelo id e que serve de portão: venda de Vendas, recebimento, devolução de compra, contagem, transferência, ordem de produção, OS) e as travas do domínio dele que já existem antes do estoque (crédito da pessoa e numeração da venda, F2: `sales.service.ts:910-918`) | a do domínio |
  | T2 | Reservas **do próprio dono** citadas em `StockMovementRequest.consumeReservation` (`inventory_reservations`, `FOR UPDATE`) e criação/obtenção idempotente dos lotes de `StockMovementRequest.newLot` (`inventory_lots`, `INSERT … ON CONFLICT`, `inventory/ledger/lot-upsert.ts`) — **feitas pelo próprio `post`** | `id` / `(product_id, code)` |
  | T2b | **Depósitos citados** nos pedidos (`inventory_locations`, `FOR SHARE`, `stock-ledger.repository.ts` `lockLocations`) — decisão da B2 (junção da onda 2): segura a corrida com a desativação do depósito (`PATCH` do depósito, `FOR UPDATE`); depósito inativo → `409 INVENTORY_LOCATION_INACTIVE` antes de qualquer saldo. Só lê e compartilha: dois movimentos no mesmo depósito não se esperam | `id` |
  | T3 | `inventory_item_stock` (empresa) — cria a linha zerada se faltar (`INSERT … ON CONFLICT DO NOTHING`) e `SELECT … FOR UPDATE` | `product_id` crescente |
  | T3' | **Releitura das marcas de lote/validade** com a T3 travada (`stock-ledger.service.ts`, logo depois de `lockCompanyStock`) — JUNCAO-O11 (risco da FIX-O11B): a edição do cadastro trava o item e a T3 existente `FOR UPDATE` antes de conferir o saldo e gravar as marcas (a T3 que falta o razão cria com a FK para o item, que espera a edição); o razão relê as marcas sob a T3 e, se mudaram, recusa `409 INVENTORY_CONCURRENT_UPDATE` (nada gravado; a nova tentativa segue a regra nova). Sem trava explícita no item: a 1ª versão (`FOR KEY SHARE` no item) deu impasse com recebimento × PDV × OS na corrida da `f5-juncao-o5` | — |
  | T4 | `inventory_stock_balances` (unidade) dos depósitos envolvidos que têm unidade | `(business_unit_id, product_id)` |
  | T5 | `inventory_location_balances` (depósito × lote) — com FEFO, **todas** as linhas `(depósito, produto)` | `(location_id, product_id, lot_id NULLS FIRST)` |
  | T6 | **Documentos vinculados** atualizados por efeito: linhas e cabeçalho do pedido de compra (`received_qty`, C2), turno do PDV (`pos_cash_registers`, `FOR SHARE` na venda — D2/D3) | por tabela nesta ordem, depois `id` |
  | T7 | Escritas que só inserem (movimentos, financeiro da F3, `AccountingEvent`, trilha) | — |

  Regras: (a) um tipo de documento é **sempre T1 ou sempre T6** — nunca os dois (recebimento é T1; pedido de compra e
  turno do PDV são T6; OS é T1); (b) ninguém trava T3–T5 de um produto depois de ter escrito movimento de outro produto
  numa ordem diferente: o `post` **trava tudo primeiro** (T2 → T3 → T4 → T5 para todos os pedidos da chamada: reservas
  citadas e lotes novos em T2, depois as linhas de saldo) e **só depois
  aplica**; (c) a **ordem de aplicação** é a ordem em que o chamador mandou os pedidos (determinística), e cada saída
  confere o disponível no momento em que é aplicada — dois pedidos do mesmo produto na mesma chamada somam a necessidade
  naturalmente; (c2) **reserva e lote dentro do `post`:** consumir a reserva baixa a coluna `reserved` da linha
  depósito × lote, que é T5; por isso o consumo **não** é chamada separada antes do `post` (travaria T5 antes de T3 e
  quebraria a ordem) — vem no pedido de movimento (`consumeReservation`), o `post` trava a reserva em T2 e, na
  aplicação, já com T3–T5 travados, marca a reserva `consumida` e baixa `reserved` **antes** da saída. Do mesmo jeito, o
  lote novo de uma entrada vem em `newLot` (exclusivo com `lotId`) e o `post` cria ou pega o lote em T2 (mesmo código com
  validade diferente → `409 INVENTORY_LOT_CONFLICT`); ninguém cria lote por fora do razão. Criar e liberar reserva
  continuam no serviço de reservas (B4), que trava a reserva (T2), toma T3 **COMPARTILHADA** (`FOR KEY SHARE` na linha da
  empresa, a mesma trava que a FK da reserva tomaria) e depois a linha do depósito × lote (T5), sem T4, sem mudar T3 e
  sem `post` antes na mesma transação (quem reserva e baixa na mesma transação reserva **depois** do `post`, ou usa só o
  `post` com `consumeReservation`); (d) "consolidar" (plano B2, passo 1) significa **agrupar para travar uma vez** por (produto, depósito,
  lote), **não** fundir pedidos: cada pedido continua um movimento com a sua `effect_key`; (e) **transferência:**
  `transfer_out` e `transfer_in` vêm na **mesma** chamada (B4) com o mesmo `origin.lineId`; o `transfer_in` recebe o valor
  do `transfer_out` pareado; `transfer_in` sem par → `422 INVENTORY_TRANSFER_UNPAIRED`; (f) **produção:** consumos e
  acabado na **mesma** chamada (B6); o `production_output` vale Σ dos `production_consume` da mesma origem + o
  `valueCents` informado nele, que aqui significa **custo adicional** (≥ 0); (g) cada movimento atualiza a linha da
  empresa **em sequência** (um `UPDATE` por movimento), então `previous_*`/`resulting_*` encadeiam e o gatilho adiado
  confere cada passo; (h) sem `pg_advisory_xact_lock` no caminho novo (o manual antigo usa, `inventory-stock.service.ts:145`):
  travas de linha na ordem acima mais os índices únicos bastam; (i) impasse (`40P01`) ou falha de serialização é bug, mas
  se acontecer vira `409 INVENTORY_CONCURRENT_UPDATE` (refazer), nunca 500; (j) **acréscimos da B2 (junção da onda 2,
  13/12):** (j1) o `FOR SHARE` dos depósitos citados (T2b acima) fica **entre T2 e T3**; (j2) com T3 travado, o `post`
  confere empresa = Σ depósitos (§2.12 (1)) e, se não bater (gravação por fora do razão depois da abertura), recusa com
  `409 INVENTORY_LEDGER_INCONSISTENT` (nada é gravado; "rode a conferência do estoque") — a mesma recusa cobre saldo de
  centavos fora do formato e linha de saldo não travada antes de aplicar; (j3) a conferência "movimento da mesma
  transação" dos dois gatilhos adiados (empresa e depósito × lote) deixou de usar `xmin` e passou à coluna
  `inventory_stock_movements.ledger_xact_id xid8`, preenchida pelo banco (gatilho `BEFORE INSERT`, valor da aplicação
  ignorado) com o id da transação de **topo** (`pg_current_xact_id()`): movimento gravado em `SAVEPOINT` liberado (D6, E3)
  passa no commit; o gatilho do depósito × lote exige também quantidade igual à variação do em mãos (migração
  `20261213000370`); (j4) **depósito padrão provisionado:** quando a empresa (ou a unidade) não tem nenhum depósito — empresa
  ou unidade criada depois da abertura da B1 —, o primeiro movimento cria o mesmo que a abertura cria (`PRINCIPAL` ou
  `UN-<código>`, padrão de venda; `resolveDefaultSalesLocation`), dentro da mesma transação; tem depósito e nenhum padrão
  → `422` com a próxima ação (marcar um depósito da unidade como padrão de venda). (k) **Turno do PDV (junção da onda 2):**
  no caminho antigo de venda e cancelamento (até a D3), a venda trava o turno `FOR SHARE` **antes** do estoque (a FK de
  `pos_sales` já tomava a trava ali); as operações de turno (D2) só travam o turno e a cobrança no cartão (D4) trava o turno
  `FOR SHARE` por último — sem ciclo hoje (provado em `f5-juncao-o2.integration.test.ts`: venda antiga × fechamento ×
  cobrança × movimento manual, 200 rodadas, nenhum impasse). A D3 inverte venda **e** cancelamento juntos para T6.
  - **Preparar fora, conferir dentro** (lição M-1 da F4): **fora** da transação — catálogo, expansão de kit e ficha,
    custo de aquisição rateado, conversão de unidade, leitura do XML, regras; **dentro** — travas na ordem acima,
    reconferência da versão/`previewHash` do documento (mudou → `409 <DOMINIO>_CONCURRENT_UPDATE` ou
    `<DOMINIO>_PREVIEW_STALE`), FEFO, disponível, **cálculo do valor** e escrita. O `post` recebe `tx` e nunca abre
    conexão; nenhuma função que recebe `tx` usa `this.database` nem `withTenantScope` (teste estático
    `f5-sem-segunda-conexao.test.ts`, A5).
- **Motivo.** O código da F2 já trava a venda, o crédito e a numeração **antes** de chamar a porta de estoque
  (`sales.service.ts:794-820`, `:910-918`), e o recebimento da C2 trava o recebimento antes do `post`: o documento de
  origem como portão (T1) é o desenho real; o que precisa ser fixo é a ordem **entre** as linhas de estoque e a regra
  "T1 ou T6, nunca os dois". Isso é suficiente para não haver ciclo de espera.
- **Alternativa rejeitada.** "Documento de origem por último" para todos (texto da regra global do plano, linhas
  127-129): obrigaria reescrever a confirmação de venda da F2 e contradiz a C2 (ver §6, achado P-01). `SERIALIZABLE` em
  tudo: troca impasse por reprocessamento em massa em loja movimentada.
- **Custo se estiver errado.** Um caminho fora da ordem cria impasse sob carga (venda do PDV × Vendas). Mitigação: teste
  de integração com ordem inversa de itens e a regra estática.
- **Como testar.** B2: `it('duas saídas simultâneas do último item: uma passa, a outra 409')`, `it('venda do PDV e venda
  de Vendas simultâneas do mesmo produto em ordem inversa de itens não travam (sem impasse)')`, `it('entrada e saída
  simultâneas: valor final = Σ razão')` (Postgres real, duas conexões de `dz23_app`); B4: `it('transferência sem saldo
  não grava nada (nem a saída)')`; B6: `it('produzir 10 unidades consome componentes × 10 e entra o acabado com a soma
  dos custos')`; A5: `f5-sem-segunda-conexao.test.ts`.

### 2.10 Idempotência e prévia

- **Decisão.**
  - **`effect_key` por movimento**, única por empresa **no caminho novo**:
    `UNIQUE (tenant_id, company_id, effect_key) WHERE effect_key IS NOT NULL AND location_id IS NOT NULL` (B1). O índice
    atual por produto (`uq_inventory_stock_movement_effect_product`, baseline `:5248`) **fica** para os movimentos
    legados, que repetem a mesma chave em vários produtos (a venda do PDV grava uma chave por venda,
    `inventory-stock.service.ts:96-102`). Formato: `<domínio>:<id do documento>:<id da linha>[:<sufixo>]`
    (`purchase-receipt:<recebimento>:<linha>`, `sale-output:<venda>:<linha>`, `transfer:<transferência>:<linha>:out|in`,
    `opening:<produto>:<depósito>`…). Quem tinha uma chave por operação (PDV legado delegado pela B2) deriva
    `<chave>:<productId>`.
  - **`fingerprint`** = SHA-256 do JSON canônico do pedido: `kind`, `productId`, `locationId`, `lotId` (o pedido, não
    o lote que o FEFO escolheu), `newLot`, `qtyMilli`, `valueCents`, `reversesMovementId`, `returnsMovementId`,
    `consumeReservation`, `origin`.
    **Fora** do fingerprint: `reason` (texto de exibição), ator e horários.
  - Dentro do `post`, **depois das travas**: `effect_key` já gravada com o mesmo fingerprint → devolve os movimentos
    gravados (`replayed: true`, nada novo); com outro fingerprint → `409 INVENTORY_IDEMPOTENCY_CONFLICT`. O índice
    único é a rede de segurança (corrida que escapar vira `23505` → o chamador refaz e cai no replay).
  - **`previewHash` das confirmações que mexem em estoque** (contagem, produção, transferência, devolução, estorno) cobre
    **o que a pessoa decide**: documento e versão, linhas, quantidades, lotes e valores **informados** (custo da compra,
    custo adicional da produção). Valores **derivados do custo médio** (falta/sobra da contagem, consumo da produção) são
    mostrados como "estimativa ao custo médio atual" e **recalculados** na confirmação, que devolve o valor real. Motivo:
    toda venda muda a posição e o arredondamento; pôr o valor estimado no hash faria a aprovação dar `PREVIEW_STALE` a
    cada venda. O valor real fica no movimento, na trilha e no evento.
- **Motivo.** Plano §18.10: mesma chave e mesmo corpo → mesmo resultado; outro corpo → 409.
- **Alternativa rejeitada.** Chave única por operação (uma por venda): não permite replay por linha nem FEFO repartido;
  índice novo sem filtro de `location_id`: falha na criação por causa dos movimentos legados (ver §6, achado P-02).
- **Custo se estiver errado.** Aprovador vê uma estimativa e o valor real difere em centavos (ou mais, se entrou compra
  no meio); o resultado mostra o valor real. Se a dona quiser bloquear também essa diferença, o hash passa a incluir o
  custo médio exibido (4 casas) — só mudança de hash.
- **Como testar.** B2: `it('mesmo effectKey e mesmo corpo devolve replayed')`, `it('mesmo effectKey com outro corpo → 409
  INVENTORY_IDEMPOTENCY_CONFLICT')`; C2: `it('recebimento confirmado duas vezes entra uma vez')`; B5: `it('preview velho →
  409 INVENTORY_PREVIEW_STALE')` (contagem mudou), `it('aprovar duas vezes não ajusta duas vezes')`.

### 2.11 Nunca saldo negativo

- **Decisão.** Os `CHECK (>= 0)` atuais ficam e ganham os do depósito × lote (B1). Saída sem disponível →
  `409 INVENTORY_INSUFFICIENT_STOCK` com `{ productId, locationId, lotId, availableQtyMilli, requestedQtyMilli }` e
  mensagem em português com a próxima ação, por exemplo: "Estoque insuficiente de Caneta azul no depósito PRINCIPAL:
  disponível 3,000. Lance uma entrada, transfira de outro depósito ou reduza a quantidade." Nada é gravado "para acertar
  depois". A venda offline do PDV que chega sem saldo **não** vira movimento: fica como pendência de estoque no documento
  do PDV (D3/D6, ADR-0008) até alguém resolver; o razão nunca registra saldo negativo.
- **Motivo.** GOAL §11 "sem saldo negativo silencioso" e o `CHECK` que já existe (decisão 5).
- **Alternativa rejeitada.** Negativo controlado por empresa: fica para a dona (PEND-80).
- **Custo se estiver errado.** Quem vende antes de lançar a entrada fica travado (com mensagem clara e atalho "lançar
  entrada") → PEND-80.
- **Como testar.** B2: `it('saída acima do disponível → 409 com availableQtyMilli e mensagem em português')`,
  `it('mensagens em português')`; B8: `it('confirmar sem saldo falha e a venda continua não confirmada')`.

### 2.12 Conferência dos três saldos

- **Decisão.** A rotina `conferencia-estoque` (`stock-reconciliation.job.ts`, B2; ligada no worker de operações pela
  B3) confere, por empresa e produto, **num único retrato** (transação `REPEATABLE READ READ ONLY` por empresa, para não
  acusar divergência de movimento concorrente):
  1. `inventory_item_stock.stock` = Σ `on_hand` de **todos** os depósitos × lotes;
  2. para cada unidade: `inventory_stock_balances.stock` = Σ `on_hand` dos depósitos daquela unidade;
  3. `inventory_item_stock.stock` = Σ `quantity` dos movimentos do caminho novo (`location_id IS NOT NULL`: da abertura em
     diante);
  4. `inventory_item_stock.stock_value_cents` = Σ `value_cents` dos movimentos do caminho novo;
  5. para cada depósito × lote: `on_hand` = Σ `quantity` dos movimentos daquele depósito e lote;
  6. `stock = 0 ⇒ stock_value_cents = 0`;
  7. `reserved` = Σ reservas `ativa`; `blocked` = Σ bloqueios não liberados.

  Valor só existe no nível da empresa (2.3): unidade e depósito conferem quantidade. Movimentos legados (anteriores à
  abertura) ficam como histórico e **não** entram nas somas 3–5; movimento legado gravado **depois** da abertura muda o
  saldo da empresa sem depósito e **aparece como divergência** — é o comportamento certo (ver §6, achados P-05 e P-06).
  Divergência → trilha `inventory.reconciliation.divergent` com produto, nível e diferença, erro isolado por empresa e
  `FinanceJobDegradedError('INVENTORY_RECONCILIATION_DIVERGENT', …)` (saúde degrada sem laço apertado). A rotina **não
  corrige** nada.
- **Motivo.** Três projeções gravadas juntas só são confiáveis se alguém prova que batem com o razão.
- **Alternativa rejeitada.** Saldos calculados na hora pela soma do razão (sem projeção): leitura cara em toda tela e em
  toda saída, e a trava precisaria de outra linha.
- **Custo se estiver errado.** Divergência só aparece na próxima rodada (não no instante). Os gatilhos adiados da B1
  barram a maior parte no commit.
- **Como testar.** B2: `stock-reconciliation-job.test.ts` — `it('sem divergência não degrada')`, `it('divergência grava a
  trilha e lança FinanceJobDegradedError')`; B5: `conferencia-estoque acha zero divergência` depois do ajuste; J3: a
  rotina sobre o banco do aceite.

### 2.13 Fato contábil (`AccountingEvent`, domínio `inventory`)

- **Decisão.** O razão chama `InventoryAccountingPort.record(tx, scope, movements, origin)` na **mesma** transação
  (`NoopInventoryAccountingPort` até a H1). A H1 agrupa os movimentos de uma operação (`origin.kind/id`) num evento, uma
  linha por movimento (`amountCents` = `value_cents` com sinal, papel `valor_estoque`), **sem conta contábil** (F8), em
  todos os ambientes (decisão 18). Total do evento = Σ valores dos movimentos da operação.

  | Movimento | Evento (H1) |
  |---|---|
  | `purchase_receipt` | `inventory.receipt.posted` |
  | `sale_output`, `pos_sale` | `inventory.cogs.posted` (CMV) |
  | `entry`, `output`, `adjustment`, `count_adjustment` | `inventory.adjustment.posted` |
  | `production_consume` + `production_output` | `inventory.production.posted` (total = custo adicional) |
  | `service_order_consume` | `inventory.service_order.consumed` |
  | estorno total (`reverses_movement_id`) de qualquer um acima | `inventory.movement.reversed` (`reversalOf` = evento original) |
  | devolução parcial (`returned_movement_id`) de venda, PDV ou OS | o mesmo tipo da saída original, com valor positivo e `refs.returnOf` = evento original |
  | `purchase_return` | `inventory.purchase_return.posted`, com `costDifferenceCents` fora das linhas (não entra no total) |
  | `transfer_out` + `transfer_in` | nenhum (líquido zero) |
  | `opening_balance` | nenhum na F5 (o valor de abertura fica no razão e em `legacy_migration_reports`; §6, achado P-07) |
- **Motivo.** ADR-0003: o fato financeiro sai versionado e na mesma transação; a classificação é da F8.
- **Alternativa rejeitada.** Evento por movimento (um por linha): a F8 receberia N eventos de uma venda e teria de
  remontar a operação.
- **Custo se estiver errado.** A F8 pode pedir outro agrupamento; o evento é só-inserção, então a mudança é uma versão
  nova do tipo.
- **Como testar.** H1: `it('venda do PDV gera inventory.cogs.posted com o CMV do razão')`, `it('estorno gera
  inventory.movement.reversed apontando o original')`, `it('total do evento = Σ valores dos movimentos da operação')`,
  `it('transferência não gera evento (valor líquido zero)')`.

## 3. Alternativas descartadas (resumo)

| Alternativa | Por que não |
|---|---|
| Custo unitário gravado com 4+ casas | Perde centavo a cada saída; o valor nunca fecha com o razão. |
| PEPS/FIFO por camadas | Exige camadas, complica devolução e transferência; sem pedido no GOAL. |
| Custo por depósito ou unidade | Transferência mudaria o custo; GOAL pede custo por empresa. |
| Saldo negativo liberado | Contra o GOAL §11; fica como opção futura da dona (PEND-80). |
| Tabela nova de razão | Dois razões até a L1; duplica o gatilho da F2. |
| Documento de origem sempre por último nas travas | Contradiz a venda da F2 e a C2; a regra "T1 ou T6" basta. |
| Reavaliação automática do custo desconhecido | Muda valor sem pessoa nem prévia (regra 6). |

## 4. O que fica para a dona e o contador

| Pendência | Pergunta | Proposta desta ADR | O que muda se a resposta for outra |
|---|---|---|---|
| **PEND-78** (dona + contador) | Custo de aquisição abate créditos de ICMS/PIS/COFINS por regime? | Não abate: `vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST` (decisão 6) | Só `allocatePurchaseCosts` (A5) e a prévia da C2/C3; o razão não muda. Entradas já gravadas não são reavaliadas (só-inserção). **Decidido em 22/12/2026 (FIX-PEND-78, CPC 16):** na entrada por XML abate o crédito recuperável pelo regime do perfil fiscal do estabelecimento — Simples nada; Presumido o ICMS; Real o ICMS, o PIS e a COFINS (não cumulativos); IPI nunca (o DZ23 não sabe se o comprador tem direito ao crédito); ICMS-ST nunca (`shared/src/acquisition-credits.ts`). Recebimento manual sem nota segue sem abater (sem valor de crédito com origem confiável). Só entradas novas. **Nota emitida de 01/01/2027 em diante (FIX-CUSTO-2027, R-F6-35):** CBS, IBS e Imposto Seletivo vêm por fora do `vNF`. Regime regular (Real, Presumido e Simples que optou, `ibs_cbs_regime = 'simples_hibrido'`): CBS e IBS não somam nem subtraem, e o crédito fica guardado por linha como "a confirmar" (`purchase_receipt_line_reform_taxes`; não é saldo). Simples na guia única e MEI: somam ao custo. Sem perfil, imune ou isenta e Simples acima do sublimite: somam, com aviso. Imposto Seletivo e combustível monofásico sempre somam. PIS e COFINS deixam de abater. A conta a pagar é o `vNFTot` (sem ele, calculado e avisado) e a devolução volta nela pelo valor cobrado (`payable_value_cents`), não pelo custo (`shared/src/acquisition-reform.ts`). A nota de 2026 não muda. |
| **PEND-79** (contador) | Custo médio por empresa ou por estabelecimento? Devolução pelo valor da saída ou pelo médio do dia? | Por empresa; devolução pelo valor da saída (§2.3, §2.5) | Escopo do custo ganha estabelecimento (nova coluna e abertura por filial); a devolução troca só o cálculo do valor. |
| **PEND-80** (dona) | Saldo negativo controlado por empresa? | Nunca na F5 (§2.11) | Uma configuração por empresa, um tipo de pendência de custo e a regra de acerto obrigatório; os `CHECK` saem só por migração própria. |
| PEND-12 (herdada) | Ratificar a NBR 5891 | Vale para todo arredondamento do estoque | Muda só `rounding.ts` e os casos de empate (nenhum dos 12 casos é empate exato). |
| F8 (sem número) | Classificação do CMV e livro de inventário | Fora da F5 | A F8 consome os eventos do §2.13. |

## 5. Contrato para as tarefas (o que cada uma faz com esta ADR)

| Tarefa | Usa | Observação desta ADR |
|---|---|---|
| A5 | §2.2, §2.3, §2.4, §2.5 | `applyValuedOutflow` (devolução de compra limitada ao valor, com diferença) completa a interface do plano. |
| B1 | §2.1, §2.6, §2.7, §2.10 | Acrescentar `returned_movement_id`; índice de `effect_key` filtrado por `location_id IS NOT NULL`; meio-par em SQL; regra "Σ unidades > empresa"; `REVOKE UPDATE, DELETE`. |
| B2 | §2.1, §2.5, §2.7–§2.12 | `StockMovementRequest` ganha `newLot`, `returnsMovementId` e `consumeReservation`; `PostedMovement` ganha `costDifferenceCents`; o `post` faz T2 (reservas do dono e lotes novos) → T3 → T4 → T5, trava tudo antes de aplicar, FEFO e consumo de reserva dentro; dona de `inventory/ledger/fefo.ts` e `lot-upsert.ts`. |
| B3 | §2.7 | Consome `pickFefo` da B2 (não cria lote nem FEFO próprios); `alertas-validade` e `conferencia-estoque` no worker. |
| B4 | §2.8, §2.9 (c2), (e) | Sem `ReservationPort.consume`; `reserve`/`release` travam T2, T3 compartilhada e depois T5, sem T4 (R-F5-13); saída e entrada da transferência na mesma chamada, pareadas por `origin.lineId`. |
| B5 | §2.6 (2), §2.10 | `previewHash` sem os valores derivados. **Acrescenta em `backend/shared/src/inventory-math.ts`**, com teste em `inventory-math.test.ts`, a função pura `surplusValue(reference: StockPosition \| null, surplusQtyMilli: number): { valueCents: number; costUnknown: boolean }` — `reference` = posição atual se `qtd > 0`, senão a última posição não zerada do caminho novo (lida pelo razão), `null` se nunca houve; resultado `divideRoundHalfEven(reference.valueCents × surplusQtyMilli, reference.qtyMilli)` com `costUnknown: false`, ou `{ 0, true }` com `null`; sobra maior que o saldo é aceita; quantidade inválida → `INVENTORY_QUANTITY_INVALID`. Nenhuma função da A5 cobre isso (`outflowValue` recusa quantidade acima do saldo). |
| B6 | §2.9 (f) | Acabado = Σ consumos + custo adicional, numa chamada. |
| B8 | §2.5 (1), §2.8, §2.9 T1 | A venda já está travada (T1) quando a porta é chamada; reserva da venda consumida pelo `post` (`consumeReservation`); liberação depois do `post`. |
| C2, C3 | §2.3, §2.7, §2.9 T1/T6 | Recebimento é T1; lote novo vai em `newLot` e é criado pelo `post` em T2; pedido de compra é T6. |
| C5 | §2.5 (3) | `cost_difference_cents` em `purchase_return_lines` e no evento. |
| D3, D6 | §2.9 T6, §2.11 | Turno em T6 (`FOR SHARE`); venda offline sem saldo = pendência fora do razão. |
| E3 | §2.5 (1–2), §2.8, §2.9 T1 | OS é T1; consumo da peça com `consumeReservation`; peça devolvida volta pelo valor da saída (`returnsMovementId`); liberação depois do `post`. |
| H1 | §2.13 | Tabela de eventos por tipo de movimento. |

## 6. Lacunas e achados

| ID | Severidade | Achado | Prova | Encaminhamento |
|---|---|---|---|---|
| P-01 | MÉDIO | A regra global do plano põe o documento de origem (inclusive `purchase_receipts`) **por último** nas travas, mas a C2 trava o recebimento **antes** do `post`, e a venda da F2 trava venda, crédito e numeração antes da porta de estoque. | plano `:127-129` × `:1225-1229`; `sales.service.ts:794-820`, `:910-918` | Esta ADR decide T1/T6 (§2.9). Regra global do plano já ajustada (plano, "Histórico de ajustes", 13/12). |
| P-02 | ALTO | O índice único `(tenant_id, company_id, effect_key)` da B1, como escrito, **falha na criação**: os movimentos do PDV gravam a mesma chave em vários produtos. | plano `:807-809`; `inventory-stock.service.ts:96-102`; índice atual por produto, baseline `:5248` | Índice filtrado por `location_id IS NOT NULL` (§2.10). Ajustar o texto da B1. |
| P-03 | MÉDIO | A B1 só prevê `reverses_movement_id` com `UNIQUE` ("estorno uma vez só"), mas a devolução parcial (decisão 4, caso 10, três devoluções que somam o original) precisa de várias ligações à mesma saída; e a B2 proíbe `valueCents` nas saídas, mas a devolução de compra sai pelo custo da entrada. | plano `:805-809`, `:865-866`, `:600-603` | Coluna `returned_movement_id` (não única) e `returnsMovementId` na porta; o razão calcula o valor a partir da original (§2.5). Ajustar B1 e B2. |
| P-04 | MÉDIO | A conferência do plano diz "empresa = Σ unidade = Σ depósito×lote", mas existe depósito **sem** unidade ("Depósito principal"), e o valor só existe na empresa. | plano `:610`, `:899-901`; decisão 8 | Fórmulas exatas em §2.12. |
| P-05 | ALTO | O PDV baixa só o saldo da empresa; `inventory_stock_balances` não é atualizado na venda, então hoje "empresa = Σ unidades" não vale. Além disso, a venda do PDV com unidade grava `business_unit_id` sem os saldos da unidade, o que o `CHECK inventory_stock_movements_unit_values_consistent` recusa — indício de que a venda do PDV num caixa com unidade **falha hoje** (não há teste de integração com unidade em `pos-f2-f1.integration.test.ts`). | `inventory-stock.service.ts:95-102` × `:473-477`; baseline `:2660`; `pos.repository.ts:208`, `:296-304` | Abertura pela regra "Σ unidades > empresa" (§2.6). A B2 (que troca o caminho do PDV) prova o caso com unidade em integração; registrar como achado da onda 0. |
| P-06 | MÉDIO | A importação de produtos da NF-e da F2-I2 grava movimento e saldo da unidade **sem** passar pelo serviço e **sem** atualizar `inventory_item_stock`; nenhuma tarefa da F5 é dona desse arquivo. | `fiscal-focus/drizzle-fiscal-product-import.repository.ts:73-113`; plugin `plugins/public-fiscal-focus.ts:150` | Depois da abertura, qualquer uso aparece na conferência (§2.12). Decidido pelo coordenador (R-F5-01): a C3 leva essa importação para o razão e a L1 tira dela a escrita de estoque. |
| P-07 | BAIXO | Abertura do legado não emite `AccountingEvent`: Σ eventos do domínio `inventory` ≠ valor do estoque pelo valor de abertura. | §2.13 | A F8 lê o valor de abertura do razão (`opening_balance`) e de `legacy_migration_reports`. |
| P-08 | BAIXO | O plano diz que o resto do arredondamento do componente de kit/ficha é "registrado no movimento", mas nenhuma coluna foi prevista. | plano `:110-111`; colunas da B1 `:805-807` | Decidido: não se grava; é reprodutível pela origem (§2.2). |
| P-09 | BAIXO | O plano pede `round_half_even(...)` em SQL na abertura; o Postgres não tem essa função e o `round(numeric)` dele arredonda o empate para longe do zero. | plano `:818` | Função meio-par própria na migração ou cálculo fora do SQL (§2.6). |
| P-10 | INFORMATIVO | `dz23_app` tem `UPDATE`/`DELETE` no razão hoje. | baseline `:6645` | B1 revoga e põe o gatilho de só-inserção (§2.1). |

## 7. Consequências

- O custo de estoque passa a existir com uma conta só, provada por 12 casos à mão e por propriedade; ADR-0001 L-07
  (custo unitário) fica resolvida: o unitário é derivado e só exibido.
- Toda tarefa da F5 que mexe em estoque passa pela mesma porta, na mesma ordem de travas e com a mesma idempotência; a
  rotina de conferência prova que as três projeções batem com o razão.
- Os textos do plano citados em §6 (P-01 a P-04, P-06, P-08, P-09) já foram ajustados pelo coordenador ("Histórico de
  ajustes", 13/12), com dois refinamentos desta ADR: consumo de reserva e lote novo dentro do `post` (§2.8, §2.9 (c2)).
  A B1 e a B2 implementam a versão desta ADR.
- O que é escolha de negócio (composição do custo, escopo do custo, devolução, negativo) está nas pendências PEND-78 a
  PEND-80, com a troca isolada em uma função ou configuração.

## 8. Testes que provam esta ADR

A5: `backend/tests/inventory-math.test.ts` (os 12 casos), `inventory-math.property.test.ts`, `quantity.test.ts`,
`purchase-cost.test.ts`, `f5-sem-segunda-conexao.test.ts`. B1: `f5-razao-de-estoque-v2-migration.test.ts`,
`f5-razao-de-estoque-v2.integration.test.ts`. B2: `stock-ledger-service.test.ts`, `stock-reconciliation-job.test.ts`,
`f5-razao-concorrencia.integration.test.ts`, `f5-razao-precisao.integration.test.ts`. B3–B6, B8, C2, C5 e H1: os testes
citados em cada item da §2. Esta ADR não tem código: o estado dela na RTM (REQ-F5-115) só muda com a auditoria da onda 0.

## 9. Histórico

- **13/12 — junção da onda 3 (B3, B4, B8, C2) e itens de estoque da auditoria F5-O2.**
  - **R-F5-12 (B4).** O repositório de reservas e bloqueios (`inventory/reservations/reservation.repository.ts`) é escritor
    permitido de `reserved`/`blocked` em `inventory_location_balances` (§2.8); nunca de `on_hand` nem de valor. Exceção
    NOMEADA na guarda `f5-razao-escritores.test.ts` (coluna a coluna) e em `inventory-holds-escritor.test.ts`. Custo se
    errado: um segundo escritor das colunas de reserva — mitigado pelas duas guardas e pela conferência (7 fórmulas).
  - **R-F5-13 (B4).** Reserva e bloqueio tomam T3 **compartilhada** (`FOR KEY SHARE` na linha da empresa) antes de T5
    (§2.8, §2.9 (c2)): a FK da reserva para a empresa tomava `FOR KEY SHARE` DEPOIS de T5 e dava impasse com a saída que
    trava a empresa `FOR UPDATE` e espera T5 (provado no RED da B4). Custo se errado: impasse com venda sob carga.
  - **B4.** Venda e OS não liberam reserva pela rota (`409 INVENTORY_RESERVATION_OWNED_BY_DOCUMENT`); lote vencido não se
    reserva, mas se bloqueia; motivo fora da impressão. Rotina `reservas-expiradas` (5 min, até 500 por empresa e rodada)
    no worker de operações.
  - **B3.** Migração `…000520` (alertas de vencimento só-inserção, um por lote e faixa — antecedência, 7 e 0 dias); fuso
    da empresa no lugar do estabelecimento; arquivo de foto da OS com id antigo nunca é apagado (id novo = UUID v7).
  - **B8.** A venda de Vendas baixa `sale_output` do depósito padrão de venda da EMPRESA (a venda não tem unidade; empresa
    que guarda só nos depósitos das unidades recebe 409 — unidade na venda fica para a E4); 4ª casa decimal ≠ 0 → 422; kit
    sem componentes → 409; "reservar no pedido" sem a porta de reservas → 409. Ligada na junção com a porta Postgres de
    reservas da B4 (`inventory/sales-inventory.wiring.ts`). Venda de contrato recorrente ficou sem estoque na junção,
    até ter regra própria de depósito; a regra é a de baixo (PEND-328). Origem `pdv` não baixa pela porta de Vendas (a `ordem_servico` entra com a E4; ver FIX-F5-O3).
  - **PEND-328 (venda de contrato recorrente; substitui a "decisão da junção").** A espera era só pela regra de depósito, e ela já
    existe para a venda comum: o depósito padrão de venda da empresa. O gerador baixa pelo MESMO adaptador de Vendas
    (`recurring-contracts/contract-stock.ts` → `SalesInventoryAdapter`), na mesma transação da cobrança e num savepoint: produto e
    kit saem, serviço não, uma vez por venda (a trava da competência e a conferência das saídas da venda seguram a rotina repetida
    ou duas ao mesmo tempo). Falta de saldo, lote vencido, kit sem componente ou cadastro incompleto não impedem a cobrança do mês:
    nada sai, nem em parte, e abre a tarefa `estoque_sem_baixa` com cada item e a falta; corrida de estoque repete a competência
    inteira. Vale para a venda gerada a partir da publicação. Venda antiga, ou gerada sem saldo, entra na lista "Vendas sem baixa de
    estoque" e só sai quando a pessoa decide, uma por uma, com a data de hoje: mês fechado não muda.
  - **PEND-328 (devolução do cliente, de qualquer venda que baixou estoque).** Cancelar já estornava pelo valor exato. A nota de
    devolução não prova que a mercadoria voltou para a prateleira: ela entra na lista "Devoluções de clientes" e a pessoa decide por
    produto. O que volta entra como `sale_reversal` com `returnsMovementId`, no depósito e no lote de onde saiu, pela parte exata do
    valor da saída (a última parte leva o resto). A decisão é um evento da venda com id tirado da devolução e da venda: uma só.
    Entrada manual, ajuste, saldo inicial ou contagem do dia da devolução em diante mudam a sugestão para não mexer.
    Datas: o saldo e o relatório de CMV mudam no dia da decisão. Nas margens dos Indicadores, o custo do que voltou sai no dia em
    que o FINANCEIRO lançou a devolução, o mesmo em que ela tira a venda do faturamento (com o mês da nota fechado, o dia do
    lançamento, não o da nota); o mês da venda não muda. Até a decisão, o custo fica. O relatório usa as linhas do razão financeiro; a conferência
    diária, os eventos contábeis e a competência do crédito. Venda cancelada é outra regra: saída e volta ficam as duas no dia da venda.
  - **PEND-328 (nota de devolução cancelada).** A volta é desfeita na mesma transação do cancelamento, uma vez só
    (`SaleReturnUndoService`): sai um `sale_output` com `reversesMovementId`, no mesmo depósito e lote, pelo valor exato que entrou, e o
    custo volta para as margens no dia em que o financeiro desfez a devolução. Lote vencido sai do mesmo jeito: a mercadoria já está
    com o cliente. O que já foi vendido de novo não sai e o saldo não fica negativo: abre a tarefa `estoque_aviso` (prioridade alta)
    com cada item, quanto falta e quanto há, e a pessoa decide pelo ajuste de estoque. O cancelamento da nota nunca é impedido por isso.
  - **PEND-328 (fora da regra).** O contrato não tem campo de entrega futura e a nota do ciclo sai como venda normal; o motor fiscal
    não conhece a operação de simples faturamento com remessa depois. Quem entrega depois completa a baixa pela lista só se faltar
    saldo no dia; com saldo, a saída é no dia da cobrança.
  - **PEND-330 (margem com custo parcial).** As duas margens dos Indicadores usam só a parte da venda que tem custo lançado, e o
    aviso ao lado diz quanto ficou de fora, na tela, no CSV, no Excel e no PDF. A conferência diária refaz a conta por outro caminho.
    Kit com um componente sem custo sai inteiro, a venda e o custo dos outros componentes. Em Vendas a saída diz a linha; no caixa ela é
    uma por produto, e cabe ao kit a parte da quantidade que ele pediu.
    O kit vale pela composição da época da venda, para o mês passado não mudar com o cadastro: em Vendas, o que saiu pela linha e o
    que a pessoa escolheu não mexer (`sales_document_events.kept_lines`); no caixa, com ou sem internet, a composição gravada na venda
    (`pos_sale_items.kit_components`). Venda do caixa anterior à coluna usa a composição de hoje, e o aviso diz que é aproximada.
  - **C2.** Tolerância zero sem aceite (a mais exige `purchases.approve`); "a menos" é informativa; divergência sem aceite →
    nada entra (`409 PURCHASE_DIVERGENCE_NOT_ACCEPTED`); recebimento sem pedido = toda linha precisa de aceite; corrida
    entre recebimentos do mesmo pedido → `409 PURCHASE_RECEIPT_ORDER_CHANGED`; despesas do cabeçalho acima das do pedido
    não viram divergência (auditadas); recebimento confirmado não se cancela (correção = devolução, C5).
  - **Auditoria F5-O2 (estoque).** A trilha `inventory.component.rounded_to_zero` (§2.2) é gravada também quando NENHUMA
    linha física sai, e o PDV antigo e Vendas passam o escritor da trilha; o estorno total (`reversesMovementId`) exige o
    depósito e o lote da original (salvo legado sem depósito) — `422 INVENTORY_REQUEST_INVALID`; `LedgerSqlClient` só
    aceita transação; o repositório do razão usa `= ANY($::uuid[])`; cursor do extrato fora do formato → 422; a trilha do
    estoque não mostra custo a quem não pode ver custo (R-F5-08); estorno manual já feito com OUTRA chave → `409
    INVENTORY_MOVEMENT_ALREADY_REVERSED`; fornecedor do lote só UUID.

- **13/12 — FIX-F5-O3 (auditoria da onda 3).**
  - **Reserva do pedido com lote (M3).** Produto com lote reserva por lote: os lotes NÃO vencidos com disponível, na ordem
    FEFO do razão (`pickFefo`: validade, sem validade por último, código, id), repartindo a linha em uma reserva por lote
    (linha do dono `<linha>:lote:<id do lote>`, estável na repetição); sem disponível bastante → 409 e nada é reservado. A
    escolha é uma LEITURA sem trava; a porta de reservas confere de novo sob T5 (a regra "FEFO só dentro do `post`" continua
    valendo para SAÍDA). Na venda faturada, cada reserva por lote vira uma saída do lote dela até a quantidade da linha (o
    resto por FEFO no `post`). Custo se errado: reserva num lote diferente do que o `post` escolheria sozinho — aceito (a
    reserva é do lote que vence primeiro no instante do pedido).
  - **Origem que Vendas não conhece (B4).** A lista das origens que não baixam pela porta de Vendas só tem origem de
    `SALES_ORIGINS` (teste estático); documento com origem fora dela → `422 SALES_INVENTORY_ORIGIN_UNKNOWN` (nem baixa nem
    ignora). A E4, ao acrescentar `ordem_servico` a `SALES_ORIGINS` e ao CHECK, acrescenta-a à lista das ignoradas.
  - **Conferência (M6, R-F5-08).** Nos níveis de VALOR (`empresa_x_razao_valor`, `saldo_zero_com_valor`) a trilha leva o valor
    em chaves `*Cents` e o resumo sem número; o corte de custo da trilha não olha caixa nem snake_case.
  - **Dono e unidades (M5).** Nos plugins de estoque (depósitos, razão, lotes, reservas/bloqueios, transferências) o dono vê
    todas as unidades mesmo sem linha de vínculo; PATCH de lote recorta pela unidade (M4: lote com saldo só fora do alcance →
    404 igual ao inexistente).
  - **Idempotência (B5).** Conclusão de transferência repetida com a mesma chave e OUTRO `previewHash` → 409; o CHECK de
    `inventory_blocks` exige chave E hash juntos.

- **14/12 — R-F5-17 (F5-B6, onda 4).** Estorno da produção pelo documento de origem (§2.5 (5)): o razão aceita `adjustment` com
  `reversesMovementId` de `production_consume`/`production_output` só não legado e com a MESMA origem (tipo e id) da original
  (`DOCUMENT_REVERSIBLE_KINDS`); a rota genérica de estorno continua recusando. Custo se errado: um estorno de produção por fora
  da ordem — mitigado pela regra da mesma origem, pelo índice único de `reverses_movement_id` e pelos testes da B6.

- **14/12 — junção da onda 4 (B5, B6, C3; a D3 está na ADR-0008 §9).**
  - **B5 (inventário).** O recorte do que aconteceu durante a contagem é pela **marca do razão** (`pg_current_snapshot()` na
    abertura e em cada contagem, comparada com o `ledger_xact_id` do movimento), não pelo relógio: venda que começou antes da
    abertura e confirmou depois entra no intervalo e não vira falta. Esperado = retrato + movimentos visíveis na marca da
    contagem e não no retrato; ajuste = contado − esperado (provado no Postgres com a conta independente "Σ de todos os
    movimentos visíveis na marca da contagem" em `f5-juncao-o4.integration`). **Um inventário ativo por depósito** (índice
    único); recontagem explícita (`recountOf`); linha não contada não é ajustada (a prévia mostra quantas); contagem cega em
    toda leitura (também na trilha: a abertura não leva o saldo do retrato); `surplusValue` em `shared/inventory-math.ts`
    (§5), igual ao do razão em 207 casos. Custo se errado: inventário que precisa de dois times no mesmo depósito espera o
    primeiro terminar — aceito (um por vez evita dois ajustes da mesma linha).
  - **B6 (ficha técnica e produção).** R-F5-17 acima. Fila por empresa só ao gravar a ficha (`pg_advisory_xact_lock`, para o
    detector de ciclo); vigência começa hoje ou depois; o detector olha versões vigentes e futuras; componente só produto com
    estoque próprio; a produção consome e entra no MESMO depósito (consumo e acabado num `post`, mesmo `ledger_xact_id`).
  - **C3 (entrada por XML).** Desvios aceitos: o XML é baixado FORA da transação e o sha256 conferido dentro ("preparar fora,
    conferir dentro"; custo: uma leitura a mais); a prévia é `POST` (corpo com as escolhas); o CHECK do produto da linha da C2
    vale só para linha sem `xml_item_number` (a linha do XML usa o vProd, não qtd × preço); recebimento XML sem pedido não
    gera divergência "não pedido"; os 4 arquivos da C2 mudaram o mínimo (`finishConfirm` extraído sem mudar a regra,
    `enterFromXml`). §6 P-06 / R-F5-01: a importação de produtos da F2-I2 entra pelo razão (`entry`, origem `nota_importada`,
    `fiscal-import:<chave>:<nItem>`) e a mesma nota nunca entra pelos dois caminhos (409 nos dois sentidos); produto com lote sem
    `rastro` único → 422; a L1 corta a gravação de estoque desse caminho. A guarda `f5-razao-escritores` não lista mais a F2-I2.
  - **Junção.** A entrada por XML reaproveita a regra de unidade do recebimento da C2 (depósito de unidade fora do alcance → 422;
    recebimento de unidade invisível para quem não tem a unidade); corrida mista PDV v2 × Vendas × XML × produção × inventário
    no mesmo produto e depósito sem impasse e com a conferência (7 fórmulas) sem divergência.

- **18/12 — junção da onda 5 (B7, C4, E3; a D5 está na ADR-0008 §9).**
  - **B7 (indicadores).** Só leitura (`inventory/analytics/*`, 3 rotas GET), numa transação `REPEATABLE READ READ ONLY`; somas no
    banco só a partir do início do período; teto de 10 000 produtos (422) e paginação. **R-F5-18:** mínimo e máximo são POR
    EMPRESA (o banco só tem `min_stock`/`max_stock` por empresa e produto; o REQ-F5-029 fala "por produto"); a resposta avisa
    `limitsScope: empresa`. Limite por depósito fica para depois da F5 (exige migração e escritor novo). **Consumo** = saídas de
    Vendas + PDV (venda v2 e rota antiga, origem `pdv_venda`) + OS (consumo de peça, E3) + produção (consumo), menos estornos e
    devoluções; produto que cruza o corte da curva fica na classe de cima; giro nulo com estoque médio zero; múltiplo de compra
    pelo fator da última linha de pedido não cancelada; lote vencido sai do disponível. Custo se errado: sugestão de compra por
    empresa quando a loja tem depósitos com necessidades diferentes — a pessoa ajusta a quantidade no pedido.
  - **C4 (conta a pagar do recebimento e último custo).** CHECK próprio `fin_documents_purchase_ref_check` (origem `compra`
    exige uuid) em vez de mexer no CHECK fiscal da F4; índice único `fin_documents_purchase_receipt_payable_key` (uma conta por
    recebimento) e a MESMA trava da nota da F4 `recebida-a-pagar` (uma conta por nota; F4→XML, XML→F4 e corrida provados).
    Categoria: "Fornecedores e insumos" do plano padrão → "Custo das mercadorias" → 1ª despesa ativa de Custos → 409; sem centro.
    Ator da conta = quem confirmou, com autoridade do sistema (`access: 'system'`, como PDV e comissões). Parcelas pela condição
    do pedido; sem pedido, pelo prazo do fornecedor ou à vista (não pelas duplicatas do XML: ler o XML dentro da transação
    violaria "preparar fora"). A porta da C4 é ligada pela junção nos confirms da C2 e da C3 (mesma transação, T7). Último custo
    só por recebimento confirmado, sem regredir (gatilho); variação recusa; alerta de alta > 10 % no sino. Risco residual
    (avaliado na junção, NÃO bloqueado): recebimento manual com conta `compra` e, ANTES do vínculo, a conta da mesma nota lançada
    pela F4 → duas contas até a pessoa ligar (o vínculo recusa com `409 PURCHASE_PAYABLE_DUPLICATE` e diz o que fazer); a F4 não
    tem como saber, antes do vínculo, que a nota é daquele recebimento, e recusar por fornecedor/valor travaria notas legítimas.
    FIX-O10B (M-03) e FIX-O11A (REQ-F5-011): fechado dos dois lados pela mesma regra (mesmo fornecedor, ±90 dias da emissão,
    nota sem entrada, sem "outra compra" para o par): a F4 e a entrada por XML recusam com recebimento manual em aberto, e o
    confirm do recebimento manual recusa (409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE) com nota que já virou conta pela F4 — o caminho é
    "confirmar e ligar" (receipt-note-links com confirm; a conta é a da nota) ou "outra compra" (purchases.approve); gatilhos
    20261213001500/001600 como rede. O vínculo continua recusando contas diferentes.
  - **E3 (execução da OS).** Peça da OS **sem FK para o razão** (`service_order_part_movements` liga movimento ↔ OS ↔ item; FK
    para o razão prenderia o down da 000200); estoque **ligado por padrão** no backend Postgres da OS (OS com peça sem saldo →
    409 ao executar); entrar em execução reserva (FEFO para lote, reserva por lote como a B4), concluir consome a reserva num
    único `post`, cancelar depois de concluída estorna pelo valor exato; valor hora fixado no início do apontamento; item de
    mão de obra = 1 × total; devolução parcial só com OS concluída e não muda o total (a E4 decide se cobra). **R-F5-19:**
    agendar a OS exige `service_orders.edit` + `calendar.create` — pelos presets só dono e administrador agendam; atendente e
    técnico não (pendência para a dona decidir os presets). **FIX-O10C (decisão da E4 sobre a devolução, Ruling R-O10C-01):**
    o faturamento NÃO cobra a peça devolvida — a venda (e a nota que sai dela) leva a quantidade líquida consumida (consumo −
    devolução), com o desconto do item proporcional e a peça devolvida inteira fora da venda; o total da OS continua o mesmo
    e a prévia mostra os dois (`serviceOrderTotalCents` e o total faturado), e devolução depois da prévia invalida o
    `previewHash`.
  - **Junção.** Os indicadores contam o consumo da OS e as saídas do PDV v2 pela origem (provado no Postgres em
    `f5-juncao-o5.integration`, numa corrida no mesmo produto e depósito com recebimento + conta, OS reservada e concluída, venda
    v2 no cartão conciliada e leituras dos indicadores no meio; no fim empresa = razão = depósitos e a conferência sem divergência).
