# ADR-0001 — Dinheiro: representação, escala, arredondamento e resíduo

- **Status:** aceito. Formaliza o que está implementado e registra as lacunas (09/12/2026, F3-PRE). Atualizado na
  F3-ARRED (09/12/2026): arredondamento pela NBR 5891 (L-01) e imputação juros → multa → principal (L-02), §7. Atualizado
  na F3-FIX9 (09/12/2026): L-11 resolvida (todo arredondamento pela NBR 5891), retrato dos encargos por baixa e parte da
  porção no crédito (§7.2), conciliação com o crédito, §5 e lacunas revistas. Atualizado na F3-FIX10 (09/12/2026):
  §8 — tarifa do provedor (pendência sem título, trava da origem, líquido 0, categoria ausente) e piso de R$ 1,00 no
  arredondamento `inteiro` do catálogo (L-11).
- **Base:** HEAD `89ae438c` (`dz23/f3-financeiro-bancos-cobranca`).
- **Normas de referência:** GOAL V3.2 §5 itens 11 e 12; Plano Mestre V3.1 §4.1 item 11 e §18.9.
- **Escopo:** domínios novos da F3 (`finance/`, `banking/`, `payments/`, `dunning/`) e a ponte com as tabelas da F2.

## 1. Contexto

O GOAL §5.11 proíbe `Number`/ponto flutuante para dinheiro, alíquota e quantidade contábil. Ele exige inteiros em
centavos (ou decimal fixo auditado), arredondamento pela ABNT NBR 5891 e alocação explícita do resíduo de centavos em
rateios e parcelas. O Plano §18.9 pede uma ADR de tipo, escala por grandeza, arredondamento, resíduo e serialização
antes de ampliar a F3. As ondas 0–6 já implementaram a maior parte. Esta ADR registra o desenho e aponta onde ele
diverge da norma.

## 2. Decisão (o que vale)

### 2.1 Representação

| Camada | Representação | Onde |
|---|---|---|
| Banco, tabelas novas da F3 | `bigint` em centavos, colunas `*_cents`, com `CHECK` de faixa `±9007199254740991` (inteiro seguro do JS) e de sinal | `backend/api/src/database/migration/scripts/20261203000300_f3_titulos_e_razao.sql:97` (`total_cents bigint`), `:120` (`CHECK total_cents BETWEEN 1 AND 9007199254740991`), `:318` (`fin_ledger_entries.amount_cents <> 0` e na faixa) |
| Banco, tabelas da F2 | `numeric(14,2)` (reais com 2 casas) | ponte em `backend/shared/src/money.ts:215-228` (`numericToCents`, recusa centavo fracionado com `MONEY_PRECISION`) e `round(valor * 100)::bigint` no SQL (regra global do plano F3, `planos/2026-12-03-F3-financeiro-bancos-cobranca.md:72-76`) |
| Drizzle | `bigint(..., { mode: 'number' })` | `backend/api/src/finance/ledger/ledger.schema.ts:14` |
| TypeScript e API | `number` inteiro de centavos, sufixo `Cents`, conferido com `Number.isSafeInteger` (`assertSafeCents`) | `backend/shared/src/money.ts:202-206`; esquema da API: `backend/api/src/routes/finance/titles.schemas.ts:17-18` (`INT.min(0/1).max(MAX_MONEY_CENTS)`) |
| Contas | `BigInt` por dentro e volta a `number` só se couber no inteiro seguro | `money.ts:208-213` (`sumCents`), `:241-244` (`fromSafeBig`), `:265-276` |
| JSON (API, webhooks internos) | número inteiro de centavos (`"amountCents": 12345`). Exato porque o valor é sempre inteiro seguro | contratos OpenAPI gerados em `backend/docs/openapi/` |
| Fronteira com provedores | conversão explícita e exata, sem conta em float: Pix BCB usa texto `"123.45"` (`backend/api/src/payments/pix-bcb/pix-bcb.adapter.ts:131-135`, `:138-144`); Asaas usa número com 2 casas montado por texto (`backend/api/src/payments/partner/asaas.adapter.ts:183-187`) e confere o valor devolvido (`:190-197`, comparações em `:298`, `:367`, `:401`) | adaptadores |
| Arquivos de extrato | CSV: inteiro × 100 + decimais em `BigInt` (`backend/api/src/banking/statements/csv-statement.ts:248`); OFX pelo parser próprio (`backend/shared/src/ofx.ts`) | D1 |

Moeda: só BRL, implícita. Nenhuma tabela da F3 tem coluna de moeda (ver lacuna L-08).

### 2.2 Escala por grandeza

| Grandeza | Escala | Implementação |
|---|---|---|
| Dinheiro | centavo (10⁻²) | `*_cents` / `*Cents` |
| Percentual de multa, juros, desconto, comissão | ponto-base (10⁻⁴ de 1, `525` = 5,25 %) | `*_bp` / `*Bp`, `applyBp` (`money.ts:128-133`); juros ao mês em bp com pro rata de 30 dias (`money.ts:230-239`); teto de multa para consumidor 200 bp (`backend/shared/src/finance.ts:57-58`, CDC art. 52 §1º) |
| Percentual de reajuste (índices) | 6 casas decimais em texto | `applyPercentDecimal` (`money.ts:135-149`) |
| Quantidade | texto decimal com até 4 casas (`numeric(14,4)`) | `multiplyQuantity` (`money.ts:117-126`) |
| Custo unitário | centavo hoje (preço unitário em `*Cents` × quantidade de 4 casas) | `multiplyQuantity`; **não há** custo unitário com mais de 2 casas (lacuna L-07, relevante para F5/F8) |
| Alíquota tributária | não existe na F3 (é da F4) | lacuna L-07 |

Não há escala universal única (Plano §18.9: "não fixar uma única escala universal"): cada grandeza tem a sua, e a
mudança de escala só acontece nas funções de `money.ts`.

### 2.3 Arredondamento (F3-ARRED: ABNT NBR 5891)

Uma regra só: **ABNT NBR 5891** — no empate exato (o descartado é 5 seguido só de zeros) o último algarismo mantido
fica **par** (0,5 → 0; 1,5 → 2; 2,5 → 2; −2,5 → −2); fora do empate, o mais próximo. Em `BigInt`, numa função só:
`divideRoundHalfEven` (`backend/shared/src/rounding.ts`), usada por `multiplyQuantity`, `applyBp`,
`applyPercentDecimal` e `proRataInterest` (`money.ts`). Até a F3-ARRED era "meio para cima afastando do zero"
(`divideHalfAwayFromZero`, removida). Valor que perderia centavo na entrada não é arredondado: `MONEY_PRECISION`.
Valor fixado pelo provedor (boleto/Pix emitido pelo PSP, multa e juros que o PSP calcula sobre o boleto vencido)
**prevalece**: o DZ23 não recalcula; a diferença, se houver, aparece como pago a mais/a menor na baixa.

Onde o arredondamento entra hoje:

| Cálculo | Regra | Arquivo:linha |
|---|---|---|
| Multa (uma vez, sobre o aberto) | `applyBp`, NBR 5891 | `backend/shared/src/finance.ts:107` |
| Juros pro rata (mês de 30 dias) | `proRataInterest`, NBR 5891 | `finance.ts:108`; `money.ts` |
| Total devido | soma exata, piso 0, menos o crédito de encargos já pagos (§7.2) | `finance.ts:112`; `backend/api/src/finance/ledger/settlement-imputation.ts` (`applyChargesCredit`) |
| Valor pago a menor | imputado **juros → multa → principal** (CC art. 354; F3-ARRED) | `settlement-imputation.ts` (`imputePayment`); `payment-webhook.service.ts` (`splitPayment` delega) |
| Rateio por categoria/centro | maior resto (abaixo) | `backend/api/src/finance/ledger/ledger-postings.ts:58-70`, `:126-133`, `:191-196`, `:227`, `:251` |
| Parcelas | divisão inteira, resto na 1ª parcela | `money.ts:182-190`; uso em `backend/api/src/finance/ledger/ledger.service.ts:207-230` |
| Venda → produtos × serviços | `allocateProportionally` | `backend/api/src/finance/ledger-receivables.adapter.ts:463` |

### 2.4 Resíduo de centavos (como está)

- **Rateio proporcional:** maior resto. Cada parte recebe o piso; os centavos que sobram vão um a um para os maiores
  restos e, no empate, para o menor índice. A soma é sempre exata (`money.ts:151-180`). Prova: `tests/finance-ledger-postings.test.ts`
  ("rateio de 1000 em 3 linhas iguais → 334/333/333").
- **Rateio da baixa pelo acumulado:** cada baixa calcula "quanto a linha deve ter depois" menos "o que já tem no
  razão". Quitado o título, cada linha fecha no centavo, mesmo com estornos no meio (`ledger-postings.ts:8-23`,
  `:126-133`). O cancelamento usa a mesma técnica (`:185-196`).
- **Parcelas:** o resto da divisão vai para a **1ª parcela** (`money.ts:182-190`).
- **Juros, multa e desconto da baixa:** rateados pelos centros de custo do título com o mesmo maior resto
  (`ledger-postings.ts:58-70`).

### 2.5 Regras de uso (normativas daqui para a frente)

1. Todo valor monetário novo é `bigint` de centavos no banco, com `CHECK` de faixa, e `*Cents` inteiro seguro no TS.
2. Toda conta passa por `backend/shared/src/money.ts`. É proibido `toFixed`, `Math.round`, `parseFloat` ou `/ 100`
   em valor de domínio. Para exibir, use `formatBRL` (`money.ts:107-115`).
3. Toda soma em SQL que volta ao TS passa por conversão que confere o inteiro seguro (ver L-05).
4. A fronteira com provedor converte por texto e confere o valor devolvido.
5. A regra de arredondamento é uma só, numa função só. Trocar a regra (L-01) muda só essa função e os testes que
   fixam os empates.

## 3. Conformidade com a norma

| Exigência | Situação | Prova |
|---|---|---|
| Sem float para dinheiro (GOAL §5.11) | **Conforme** no código novo da F3, com exceções de exibição e no adaptador legado (L-04, L-06) | `money.ts`, migrações `*_cents` |
| Inteiros em centavos (`bigint`) | **Conforme** | `20261203000300_f3_titulos_e_razao.sql:97,120,318` |
| Arredondamento ABNT NBR 5891 | **Conforme** desde a F3-ARRED (L-01 resolvida; texto oficial da norma não lido — risco aceito, §7.1) | `backend/shared/src/rounding.ts`; `backend/tests/rounding-nbr5891.test.ts`, `backend/tests/f3-arred-rounding.test.ts`; `money-f3.test.ts` (`proRataInterest(1500, 100, 1)` → `0`) |
| Resíduo explícito em rateio e parcela | **Conforme** (regra determinística e testada) | `money.ts:151-190`; `tests/money.test.ts:215-230`; `tests/finance-ledger-postings.test.ts:93-106` |
| Serialização exata | **Conforme** dentro da faixa do inteiro seguro; somas sem conferência (L-05) | `titles.schemas.ts:17-18` |

### 3.1 Sobre a NBR 5891

A NBR 5891 (regras de arredondamento na numeração decimal) difere do "meio para cima" só no **empate exato**: quando o
algarismo descartado é 5 seguido só de zeros, o último algarismo mantido fica como está se for par e sobe uma unidade
se for ímpar (resultado par). Nos demais casos (descartado < 5 → mantém; > 5, ou 5 seguido de algo diferente de zero
→ sobe) as duas regras dão o mesmo resultado. O texto da norma é pago e não foi lido nesta tarefa: a regra acima
precisava ser conferida com o texto oficial (PEND-12). Na F3-ARRED a regra foi adotada em autonomia (§7.1), com a
leitura acima — a mesma do arredondamento bancário (half-even) —, e PEND-12 aguarda ratificação.

Exemplo do próprio código: juros de 1 % ao mês por 1 dia sobre R$ 15,00 = 0,5 centavo. Antes dava **1 centavo**;
pela NBR 5891 dá **0 centavo** (0 é par) — `tests/money-f3.test.ts`. Diferença máxima: R$ 0,01 por cálculo e só em
empate exato.

## 4. Lacunas

| ID | Severidade | Lacuna | Prova | Encaminhamento |
|---|---|---|---|---|
| L-01 | **RESOLVIDA (F3-ARRED)** — era MÉDIO | Arredondamento era "meio para cima afastando do zero", e não a NBR 5891 exigida pelo GOAL §5.11. Afetava multa, juros, percentuais e quantidade (≤ R$ 0,01 por cálculo, só em empate exato). | Feito: `backend/shared/src/rounding.ts` (`divideRoundHalfEven`), usado pelas 4 funções de `money.ts`; testes `rounding-nbr5891.test.ts`, `f3-arred-rounding.test.ts`, `money-f3.test.ts` | Feito na F3-ARRED. Falta só a ratificação da dona e a conferência do texto oficial da norma (PEND-12). A regra antiga ficou só para refazer a conta de baixa legada (`divideRoundHalfAwayLegacy`, F3-FIX9). |
| L-02 | **RESOLVIDA (F3-ARRED)** — era MÉDIO | Pagamento a menor era imputado **principal → multa → juros**; o Código Civil, art. 354, manda juros antes do capital, salvo estipulação em contrário. | Feito: `settlement-imputation.ts` (`imputePayment`, `PAYMENT_IMPUTATION_ORDER`), `payment-webhook.service.ts` (`splitPayment` delega) | Feito na F3-ARRED, ordem fixa juros → multa → principal (sem tela de estipulação, §7.2). Falta a ratificação da dona e do jurídico (PEND-13). |
| L-03 | BAIXO | O resto das parcelas vai sempre para a 1ª parcela. É explícito e testado, mas não é configurável (há quem prefira a última). | `money.ts:182-190` | Manter. Registrar na tela de parcelamento (I1) que a 1ª parcela leva o resto. |
| L-04 | BAIXO | O adaptador legado da F2 arredonda valores antigos com mais de 2 casas por `Number(...).toFixed(2)` (float; `1.005.toFixed(2)` = `"1.00"`). | `backend/api/src/finance/sales-receivables.adapter.ts:441-445` | Sai com a C5 (corte do legado). Até lá, só lê dado legado. |
| L-05 | BAIXO | Somas feitas no SQL voltam como texto e viram `Number(...)` sem conferir o inteiro seguro. Uma linha não passa de 2⁵³−1 (`CHECK`), mas a soma pode passar. O caso é improvável (R$ 90 trilhões). | `backend/api/src/finance/ledger/ledger.repository.ts:366-367`, `:394-404` | Criar `bigintTextToCents` em `money.ts` (texto → `BigInt` → `fromSafeBig`) e usar em todo `::text` somado. Pode entrar na F3-ARRED. |
| L-06 | BAIXO | Textos de mensagem formatam valor com `(cents / 100).toFixed(2)` em vez de `formatBRL`. É só exibição, mas foge da regra 2.5-2 e pode divergir de `formatBRL` (milhar). | `backend/api/src/banking/dda/dda.service.ts:68` (HEAD); `backend/api/src/payments/mandates/mandate-charges.job.ts:77` | Trocar por `formatBRL` (pode entrar na F3-FIX6 ou na F3-ARRED). Linha igual em `7befa143`. |
| L-07 | MÉDIO (para F4/F5/F8) | Não há escala para custo unitário com mais de 2 casas nem para alíquota tributária. Hoje não faz falta na F3, mas F4 (alíquotas), F5 (custo médio de estoque) e F8 (custo contábil) vão precisar. | `money.ts` (só centavo, bp, quantidade de 4 casas e percentual de 6 casas) | Nova ADR antes da F4: escala por grandeza fiscal e de custo, decimal fixo (`numeric(p,s)` + texto decimal no TS) e regra de arredondamento por obrigação fiscal (layouts oficiais). **Alíquota tributária: resolvida pela ADR-0004 (F4-A2, 09/12/2026)** — alíquota, redução e MVA em ppm inteiro (não `numeric`), imposto pela NBR 5891 por item, total = soma dos itens. **Custo unitário com mais de 2 casas: resolvido pela ADR-0007 (F5-A2, 13/12/2026)** — custo de estoque guardado como valor total em centavos por empresa e produto; o unitário (4 casas, NBR 5891) é derivado e só exibido, nunca gravado como fonte. |
| L-08 | INFORMATIVO | Moeda implícita (BRL) e sem coluna `currency`. Correto para a F3; o `AccountingEvent` já leva `currency: 'BRL'` (ADR-0003) para não precisar migrar depois. | migrações `2026120300*` | Nada a fazer na F3. |
| L-09 | INFORMATIVO | A API limita a `MAX_MONEY_CENTS` (≈ R$ 999 bilhões, faixa do `numeric(14,2)` da F2), e o banco da F3 aceita até 2⁵³−1. O limite efetivo é o menor dos dois, o que é seguro. | `money.ts:16`; `titles.schemas.ts:17-18`; `20261203000300_f3_titulos_e_razao.sql:120` | Documentado. |
| L-10 | MÉDIO | Tarifa do provedor (valor líquido × bruto) não é registrada. A baixa usa o valor bruto pago; a tarifa só aparece se alguém conciliar a linha do extrato com uma regra de "Tarifas bancárias". O saldo da conta do provedor no DZ23 diverge do real até a conciliação. | `payment-webhook.service.ts` (usa o valor pago); categoria de sistema `tarifas` em `backend/api/src/finance/setup/default-chart.ts:45` | Tarefa **F3-TARIFA** (onda 7 ou antes): gravar a tarifa como fato próprio (lançamento de despesa financeira vinculado à baixa) quando o provedor informar o líquido. Gera `AccountingEvent` `payment.provider_fee.recorded` (ADR-0003). |
| L-11 | **RESOLVIDA (F3-FIX9)** — era BAIXO | Três arredondamentos fora do `money.ts` eram "meio para cima": (a) preço do catálogo com arredondamento `inteiro`; (b) ticket médio do relatório de vendas; (c) acumulado do índice de reajuste na 6ª casa (dois acumuladores). E o reajuste do catálogo arredondava só o acréscimo enquanto devia arredondar o preço final (lista percentual idem). | Feito: `routes/catalog/price-adjustment.ts` (`applyRounding` 'inteiro': R$ 10,50 → R$ 10,00, R$ 11,50 → R$ 12,00); `sales-reports/sales-report.service.ts` (`divideCentsNbr5891`); `recurring-contracts/adjustment.ts` (`accumulate`) e `integrations/index-rates/index-rate.port.ts` (`accumulatePercents`); reajuste do catálogo e lista percentual pelo MESMO `adjustByBp` (`money.ts`, preço final, 0 centavo de diferença em empate). Testes: `tests/f3-fix9.test.ts` (item 3) | Decisão do coordenador por consistência com o GOAL §5.11 (o `inteiro` também segue a NBR 5891). Muda o preço só em empate exato: R$ 10,50 com "inteiro" passa a R$ 10,00 (antes R$ 11,00). |

## 5. Consequências

- O desenho atende à proibição de float, à alocação de resíduo e, desde a F3-ARRED e a F3-FIX9, à NBR 5891 em todo
  arredondamento (L-01 e L-11 resolvidas). O que falta é de ratificação, não de código: o texto oficial da norma
  (PEND-12) e a imputação juros → multa → principal com o jurídico (PEND-13).
- A troca de regra mudou valores esperados em testes de juros, multa, preço e acumulado do índice, sempre só em empate
  exato e com o motivo registrado (Plano §18.8). Não é regressão.
- Valores já gravados não mudam (o razão é só inserção). A regra entra no `AccountingEvent` (`ruleVersion`, ADR-0003) e,
  desde a F3-FIX9, em cada baixa (`fin_settlements.charges_rounding_rule`, junto com os encargos próprios dela), para a
  F8 e o crédito de encargos saberem qual regra gerou cada valor. Baixa antiga sem esse retrato é refeita com
  `half-away-v1`, a regra que a gerou.

## 6. Testes que provam esta ADR

`backend/tests/money.test.ts`, `backend/tests/money-f3.test.ts`, `backend/tests/finance-ledger-postings.test.ts`,
`backend/tests/finance-ledger-service.test.ts`, `backend/tests/finance-ledger-service.integration.test.ts`,
`backend/tests/csv-statement.test.ts`, `backend/tests/pix-formats.test.ts`, `backend/tests/partner-payments.contract.test.ts`,
`backend/tests/f3-titulos-e-razao-migration.test.ts`. Última execução registrada: F3-FIX5, `test:rapido` 667 arquivos /
7003 testes verdes (`evidencias/F03/FIX5/48-backend-test-rapido.txt`).

## 7. Decisões da F3-ARRED (09/12/2026, em autonomia; aguardam ratificação da dona)

### 7.1 Arredondamento: ABNT NBR 5891 (PEND-12)

- **Decisão:** todo arredondamento de dinheiro do DZ23 segue a NBR 5891 — empate exato vai para o par; fora do
  empate, o mais próximo. Vale para multa, juros pro rata, percentuais em pontos-base (comissão, desconto, regra de
  preço), reajuste por percentual decimal e preço × quantidade. Uma função só (`divideRoundHalfEven`,
  `backend/shared/src/rounding.ts`); `money.ts` não tem mais outra regra.
- **Rateio e parcelas não arredondam:** alocam o resíduo de centavos, de forma determinística — rateio pelo maior
  resto (empate de restos → menor índice; soma sempre exata), parcelas com o resto na 1ª (§2.4, L-03). Provado em
  `backend/tests/f3-arred-rounding.test.ts`.
- **Valor do provedor prevalece:** boleto/Pix emitido pelo PSP (valor, multa e juros que o PSP aplica no vencido) não
  é recalculado. O DZ23 só reparte o que o provedor informou como pago.
- **Versão da regra no evento contábil:** `AccountingEvent.ruleVersion.money` = `nbr5891-half-even-v1` nos fatos novos;
  os gravados antes (e o preenchimento da 001770) ficam com `half-away-v1`, a regra que gerou os valores deles. O
  razão é só inserção: nada já gravado muda.
- **Banco:** juros e multa não são calculados no SQL (as tabelas só conferem `total = principal + multa + juros −
  desconto`), então não há conta SQL para manter igual. As migrações antigas de cópia do legado (`round(...)` do
  Postgres, meio para cima) já rodaram e não são refeitas.
- **Risco aceito:** o texto oficial da NBR 5891 (norma paga) não foi lido; a regra adotada é a leitura usual (e a do
  próprio GOAL §5.11). Diferença em relação ao antigo: no máximo R$ 0,01 por cálculo, só em empate exato, em favor de
  quem paga ou de quem recebe conforme o dígito. Se o texto oficial disser outra coisa, a troca é só em
  `rounding.ts` e nos testes de empate.

### 7.2 Imputação do pagamento a menor: Código Civil art. 354 (PEND-13)

- **Decisão:** o pagamento a menor (aviso do provedor e "aplicar em outra parcela" de pagamento sem título) é imputado
  na ordem **juros → multa → principal** (`PAYMENT_IMPUTATION_ORDER`, `imputePayment` em
  `backend/api/src/finance/ledger/settlement-imputation.ts`). O desconto só vale no pagamento integral.
- **Sem configuração "principal primeiro":** não existe onde a empresa ou o contrato registre a estipulação em
  contrário (nem coluna nem tela). Por decisão do coordenador, não se cria tela agora; a ordem padrão é fixa e
  documentada aqui. A baixa manual com valores explícitos continua sendo escolha de quem baixa.
- **Baixa só de encargos:** se o pago não cobre os encargos, a baixa grava principal 0 com juros e/ou multa (migração
  `20261203001798_f3_arred_baixa_de_encargos.sql`: `fin_settlements_amounts_check` aceita principal 0 se principal +
  multa + juros ≥ 1). A parcela segue aberta. A API de baixa manual continua exigindo principal ≥ 1 (OpenAPI igual).
- **Crédito de encargos:** o devido é "multa e juros do principal aberto desde o vencimento". Depois de uma imputação
  juros-primeiro, parte desses encargos já foi paga; sem crédito, seria cobrada de novo. `chargesCredit` percorre as
  baixas ativas da parcela (estornadas saem) e acumula o que cada uma pagou de multa e de juros **acima** dos encargos
  do próprio principal que quitou; o que pagou **abaixo** consome o crédito (nunca abaixo de zero — dispensa ou baixa
  antiga sem encargos não ressuscita cobrança). Usado no devido do serviço do razão (`amountDue`, padrão da baixa) e
  no valor da cobrança nova (`charges.service.ts`). Exemplo provado (`tests/f3-arred-contract.ts`): R$ 100,00 vencido
  em 10/03, pago R$ 50,00 em 25/03 → juros 0,50, multa 2,00, principal 47,50; em 09/04 o resto deve R$ 52,50 + juros
  0,26 (sem multa de novo); multa total = 2 % de R$ 100,00.
- **Razão e evento:** a baixa só de encargos lança juros/multa em caixa e competência como qualquer baixa; o
  `AccountingEvent` tem as mesmas linhas do razão (differenceCents = 0, provado em memória e no Postgres).
- **Retrato por baixa (F3-FIX9, migração 001801):** cada baixa grava os encargos do PRÓPRIO principal que quitou
  (`own_fine_cents`, `own_interest_cents`) e a regra (`charges_rounding_rule`). O crédito sai desse retrato — mudar multa
  ou juros do título depois não muda o que já foi pago. Baixa sem retrato (anterior à 001801) refaz a conta como antes,
  com as condições atuais e a regra `half-away-v1` (a que a gerou: sem o centavo espúrio do empate).
- **Parte da porção (F3-FIX9):** a baixa de uma porção do aberto usa e consome só a parte DELA no crédito
  (proporcional ao principal sobre o aberto antes dela; quem quita o aberto inteiro leva o crédito inteiro). Dispensar
  multa/juros numa porção não come o crédito das outras. O total cobrado ao fim é o mesmo de quitar tudo de uma vez.
  Provado em memória e no Postgres (`tests/f3-fix9-contract.ts`).
- **Conciliação (F3-FIX9):** a sugestão de baixa nova compara a linha do extrato com o devido JÁ com o crédito
  (`InstallmentCandidate.chargesCredit`, lido das baixas da parcela).
- **Riscos aceitos:** (a) a escolha juros → multa entre os encargos é leitura do art. 354 (juros de mora antes da
  multa) e precisa do jurídico; (b) baixa legada (sem retrato) ainda usa as condições atuais do título; (c) o boleto já
  emitido com multa/juros do PSP pode cobrar de novo a multa paga adiantada: vale o valor do provedor, e a diferença
  vira pagamento a mais (pendência "sem título") para uma pessoa resolver — registrado como PEND-22; (d) cada baixa
  arredonda os encargos próprios e a parte da porção (NBR 5891), então o crédito pode diferir em 1 centavo por baixa do
  cálculo contínuo.

## 8. Decisões da F3-FIX10 (09/12/2026)

### 8.1 Tarifa do provedor (L-10, complemento)

- **Tarifa baixada mesmo quando o principal vira pendência sem título.** Quando o pagamento chega numa cobrança
  encerrada (ou com o título cancelado) o dinheiro vira pagamento sem título (pendência, pelo BRUTO) — e a tarifa é
  registrada e baixada assim mesmo, na conta das cobranças. Motivo: o provedor descontou a tarifa de verdade; o saldo da
  conta do provedor no DZ23 só bate com o extrato dele se a tarifa sair. A pendência resolve o principal (aplicar em
  outra parcela ou devolver); a tarifa não depende dela. (Ruling do coordenador, auditoria Qwen do lote 13.)
- **Título da tarifa travado pela origem.** `cobranca` entrou em `LOCKED_ORIGINS`: a pessoa não edita nem cancela o
  título da tarifa (409 `FINANCE_TITLE_LOCKED_BY_ORIGIN`); só o fluxo da cobrança (`via: 'cobranca'`) cancela/devolve.
  Estorno da baixa segue livre, como em toda origem travada. O índice `fin_documents_origin_key` (000300) continua com
  as 4 origens de antes (`ORIGIN_KEY_ORIGINS`); a referência da tarifa é única pelo índice próprio da 001802.
- **Líquido 0 é inválido.** Líquido informado igual a 0 (tarifa = bruto) é tratado como informação inválida: a baixa
  segue pelo bruto, sem tarifa, e o log de aviso leva só o provedor e o código (`NET_ZERO_OR_FULL_FEE`), nenhum valor,
  id ou dado de pessoa.
- **Categoria `tarifas` ausente** (empresa fora do seed): a baixa do cliente NÃO falha; a tarifa fica PENDENTE,
  registrada na trilha (`charge.provider_fee.category_missing`, com bruto, líquido, tarifa e conta) e no log
  (`payment_webhook.provider_fee_pending`). A procura da categoria vem antes de qualquer gravação da tarifa.
- **Devolução da tarifa (`providerFeeRefundedCents`)**: nenhum adaptador informa hoje (documentado na porta); o ramo
  existe e é testado com o evento montado à mão.

### 8.2 L-11 complemento: piso de R$ 1,00 no arredondamento `inteiro` do catálogo

- Arredondamento `inteiro` (NBR 5891) de preço POSITIVO nunca vira R$ 0,00: se o resultado for zero, vale R$ 1,00
  (R$ 0,50 → R$ 1,00; R$ 0,49 → R$ 1,00; R$ 0,00 continua R$ 0,00). Acima de R$ 1,00 a regra não muda (R$ 1,50 → R$ 2,00;
  R$ 2,50 → R$ 2,00). Decisão de produto do coordenador (auditoria do lote 12): produto com preço não pode zerar por
  arredondamento. Código: `applyRounding` em `backend/api/src/routes/catalog/price-adjustment.ts`; testes em
  `tests/f3-fix10-lote12.test.ts`. Custo se errado: uma regra a remover.

### 8.3 Regra de arredondamento desconhecida

- `divideByRule` só aceita as versões gravadas (`nbr5891-half-even-v1`, `half-away-v1`); qualquer outro texto falha com
  `MONEY_ROUNDING_RULE_UNKNOWN` (antes caía calado no meio-par).
