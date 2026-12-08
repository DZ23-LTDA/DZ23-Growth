# ADR-0001 — Dinheiro: representação, escala, arredondamento e resíduo

- **Status:** aceito. Formaliza o que está implementado e registra as lacunas (09/12/2026, F3-PRE).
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

### 2.3 Arredondamento (como está)

Uma regra só no código novo: **"meio para cima" afastando do zero** (0,5 → 1; −0,5 → −1), em `BigInt`:
`divideHalfAwayFromZero` (`backend/shared/src/money.ts:278-283`), usada por `multiplyQuantity`, `applyBp`,
`applyPercentDecimal` e `proRataInterest` (`money.ts:125`, `:132`, `:148`, `:238`). Valor que perderia centavo na
entrada não é arredondado: `MONEY_PRECISION` (`money.ts:102`, `:225`, `:252`).

Onde o arredondamento entra hoje:

| Cálculo | Regra | Arquivo:linha |
|---|---|---|
| Multa (uma vez, sobre o aberto) | `applyBp`, meio para cima | `backend/shared/src/finance.ts:107` |
| Juros pro rata (mês de 30 dias) | `proRataInterest`, meio para cima | `finance.ts:108`; `money.ts:234-239` |
| Total devido | soma exata, piso 0 | `finance.ts:112` |
| Valor pago a menor | imputado **principal → multa → juros** | `backend/api/src/payments/webhooks/payment-webhook.service.ts:206-217` |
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
| Arredondamento ABNT NBR 5891 | **Divergente** (L-01) | `money.ts:278-283`; teste que fixa o empate: `backend/tests/money-f3.test.ts:96` (`proRataInterest(1500, 100, 1)` → `1`; "0,5 → 1") |
| Resíduo explícito em rateio e parcela | **Conforme** (regra determinística e testada) | `money.ts:151-190`; `tests/money.test.ts:215-230`; `tests/finance-ledger-postings.test.ts:93-106` |
| Serialização exata | **Conforme** dentro da faixa do inteiro seguro; somas sem conferência (L-05) | `titles.schemas.ts:17-18` |

### 3.1 Sobre a NBR 5891

A NBR 5891 (regras de arredondamento na numeração decimal) difere do "meio para cima" só no **empate exato**: quando o
algarismo descartado é 5 seguido só de zeros, o último algarismo mantido fica como está se for par e sobe uma unidade
se for ímpar (resultado par). Nos demais casos (descartado < 5 → mantém; > 5, ou 5 seguido de algo diferente de zero
→ sobe) as duas regras dão o mesmo resultado. O texto da norma é pago e não foi lido nesta tarefa: a regra acima
precisa ser conferida com o texto oficial antes da implementação (PEND-12 em `PENDENCIAS.md`).

Exemplo do próprio código: juros de 1 % ao mês por 1 dia sobre R$ 15,00 = 0,5 centavo. Hoje dá **1 centavo**
(`tests/money-f3.test.ts:96`). Pela NBR 5891 daria **0 centavo** (0 é par). Diferença máxima: R$ 0,01 por cálculo e só
em empate exato.

## 4. Lacunas

| ID | Severidade | Lacuna | Prova | Encaminhamento |
|---|---|---|---|---|
| L-01 | MÉDIO | Arredondamento é "meio para cima afastando do zero", e não a NBR 5891 exigida pelo GOAL §5.11. Afeta multa, juros, percentuais e quantidade. Impacto ≤ R$ 0,01 por cálculo, só em empate exato; mas contraria regra explícita do GOAL. | `money.ts:278-283`; `tests/money-f3.test.ts:92-96` | Tarefa **F3-ARRED**: `divideHalfEven` (NBR 5891) em `money.ts`, troca nas 4 funções, testes de empate positivos e negativos, nova linha de base dos valores esperados. Precisa conferir o texto da norma (PEND-12) e decidir se juros e multa do contrato seguem a norma ou a regra do provedor. Fazer antes das telas (ondas 7–8). |
| L-02 | MÉDIO | Pagamento a menor é imputado **principal → multa → juros**. O Código Civil, art. 354, manda imputar primeiro nos juros vencidos e depois no capital, salvo estipulação em contrário. A ordem atual pode estar certa se o contrato disser isso, mas o DZ23 não registra a estipulação. | `payment-webhook.service.ts:206-217` | Validar com contador/jurídico (PEND-13). Se a regra legal prevalecer, a ordem passa a ser configurável por empresa, com padrão juros → multa → principal. Entra na F3-ARRED. |
| L-03 | BAIXO | O resto das parcelas vai sempre para a 1ª parcela. É explícito e testado, mas não é configurável (há quem prefira a última). | `money.ts:182-190` | Manter. Registrar na tela de parcelamento (I1) que a 1ª parcela leva o resto. |
| L-04 | BAIXO | O adaptador legado da F2 arredonda valores antigos com mais de 2 casas por `Number(...).toFixed(2)` (float; `1.005.toFixed(2)` = `"1.00"`). | `backend/api/src/finance/sales-receivables.adapter.ts:441-445` | Sai com a C5 (corte do legado). Até lá, só lê dado legado. |
| L-05 | BAIXO | Somas feitas no SQL voltam como texto e viram `Number(...)` sem conferir o inteiro seguro. Uma linha não passa de 2⁵³−1 (`CHECK`), mas a soma pode passar. O caso é improvável (R$ 90 trilhões). | `backend/api/src/finance/ledger/ledger.repository.ts:366-367`, `:394-404` | Criar `bigintTextToCents` em `money.ts` (texto → `BigInt` → `fromSafeBig`) e usar em todo `::text` somado. Pode entrar na F3-ARRED. |
| L-06 | BAIXO | Textos de mensagem formatam valor com `(cents / 100).toFixed(2)` em vez de `formatBRL`. É só exibição, mas foge da regra 2.5-2 e pode divergir de `formatBRL` (milhar). | `backend/api/src/banking/dda/dda.service.ts:68` (HEAD); `backend/api/src/payments/mandates/mandate-charges.job.ts:77` | Trocar por `formatBRL` (pode entrar na F3-FIX6 ou na F3-ARRED). Linha igual em `7befa143`. |
| L-07 | MÉDIO (para F4/F5/F8) | Não há escala para custo unitário com mais de 2 casas nem para alíquota tributária. Hoje não faz falta na F3, mas F4 (alíquotas), F5 (custo médio de estoque) e F8 (custo contábil) vão precisar. | `money.ts` (só centavo, bp, quantidade de 4 casas e percentual de 6 casas) | Nova ADR antes da F4: escala por grandeza fiscal e de custo, decimal fixo (`numeric(p,s)` + texto decimal no TS) e regra de arredondamento por obrigação fiscal (layouts oficiais). |
| L-08 | INFORMATIVO | Moeda implícita (BRL) e sem coluna `currency`. Correto para a F3; o `AccountingEvent` já leva `currency: 'BRL'` (ADR-0003) para não precisar migrar depois. | migrações `2026120300*` | Nada a fazer na F3. |
| L-09 | INFORMATIVO | A API limita a `MAX_MONEY_CENTS` (≈ R$ 999 bilhões, faixa do `numeric(14,2)` da F2), e o banco da F3 aceita até 2⁵³−1. O limite efetivo é o menor dos dois, o que é seguro. | `money.ts:16`; `titles.schemas.ts:17-18`; `20261203000300_f3_titulos_e_razao.sql:120` | Documentado. |
| L-10 | MÉDIO | Tarifa do provedor (valor líquido × bruto) não é registrada. A baixa usa o valor bruto pago; a tarifa só aparece se alguém conciliar a linha do extrato com uma regra de "Tarifas bancárias". O saldo da conta do provedor no DZ23 diverge do real até a conciliação. | `payment-webhook.service.ts` (usa o valor pago); categoria de sistema `tarifas` em `backend/api/src/finance/setup/default-chart.ts:45` | Tarefa **F3-TARIFA** (onda 7 ou antes): gravar a tarifa como fato próprio (lançamento de despesa financeira vinculado à baixa) quando o provedor informar o líquido. Gera `AccountingEvent` `payment.provider_fee.recorded` (ADR-0003). |

## 5. Consequências

- O desenho atual atende à proibição de float e à alocação de resíduo. A única divergência normativa material é o
  empate da NBR 5891 (L-01), mais a ordem de imputação (L-02), que é jurídica.
- Trocar o arredondamento muda valores esperados em testes de juros e multa. Os testes que fixam empates precisam ser
  reescritos com o motivo registrado (Plano §18.8). Não é regressão.
- Valores já gravados não mudam (o razão é só inserção). A troca vale para os fatos novos, e a data da troca entra no
  `AccountingEvent` (`ruleVersion`, ADR-0003) para a F8 saber qual regra gerou cada valor.

## 6. Testes que provam esta ADR

`backend/tests/money.test.ts`, `backend/tests/money-f3.test.ts`, `backend/tests/finance-ledger-postings.test.ts`,
`backend/tests/finance-ledger-service.test.ts`, `backend/tests/finance-ledger-service.integration.test.ts`,
`backend/tests/csv-statement.test.ts`, `backend/tests/pix-formats.test.ts`, `backend/tests/partner-payments.contract.test.ts`,
`backend/tests/f3-titulos-e-razao-migration.test.ts`. Última execução registrada: F3-FIX5, `test:rapido` 667 arquivos /
7003 testes verdes (`evidencias/F03/FIX5/48-backend-test-rapido.txt`).
