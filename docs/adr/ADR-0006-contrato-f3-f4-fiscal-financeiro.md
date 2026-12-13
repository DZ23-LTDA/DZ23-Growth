# ADR-0006 — Contrato F3↔F4: retenções, liquidação, devolução e split payment

- **Status:** proposto (F4-A4, 09/12/2026). A implementação é da H4 (portas, vínculo e testes de contrato), com os tipos
  de evento criados pela H3 e o consumo da baixa pela H2. Vira "aceito" depois da auditoria da onda em que a H4 entrar
  e do CI do retrato.
- **Base:** branch `dz23/f4-fiscal-notas-reforma`, HEAD `f3d91bf7`. Citações `arquivo:linha` conferidas nesse SHA.
- **Normas de referência:** Plano Mestre V3.1 §18.14 (Reforma e split payment: "a F4 é dona dos documentos fiscais e
  motor tributário; a F3 é dona dos efeitos financeiros, liquidação e conciliação") e §18.12 ("não presumir regras
  ainda não publicadas"); GOAL V3.2 §10; plano da F4 (decisões 10 e 11, risco 5, tarefas E4, H2, H3, H4); ADR-0001
  (dinheiro), ADR-0002 (datas), ADR-0003 (`AccountingEvent`), ADR-0004 (motor tributário).
- **Requisitos:** REQ-F4-060, REQ-F4-061.
- **Versão do contrato:** `fiscal-finance-contract:v1`.

> **Regra desta ADR sobre lei:** nenhuma alíquota, prazo, cronograma ou regra de split payment aparece como fato. Os
> exemplos numéricos são **SINTÉTICOS**. Ato citado sem artigo conferido é **pista** e está marcado "a confirmar na
> fonte oficial (K1)".

## 1. Contexto

A F3 tem um razão só-inserção com um ponto de escrita (`FinanceLedgerService`,
`backend/api/src/finance/ledger/ledger.service.ts:296-311`), baixas com idempotência (`settle`/`reverseSettlement`,
`:336-342`) e o outbox contábil `AccountingEvent` (ADR-0003; tipos em
`backend/api/src/accounting-events/accounting-event.ts:39-57`, domínios em `:68-69`, papéis de valor em `:71-75`,
tipos de estorno em `:66`). A F4 vai emitir notas que **mudam o que o financeiro deve esperar receber** (retenções na
fonte), que precisam ser **conferidas contra o que entrou** (liquidação) e que podem **devolver valor** (devolução). Sem
contrato, os dois lados inventariam a regra do outro: o fiscal baixando título ou o financeiro calculando imposto.

Hoje a ligação não existe: o ADR-0003 §4 (`docs/adr/ADR-0003-accounting-event.md:252-258`) promete que a F4 consome
`finance.settlement.created`, e nada consome; a baixa exige conta bancária (`ledger.service.ts:604`), então uma
dedução sem caixa não tem onde entrar; as origens de título não conhecem a nota (`backend/shared/src/finance.ts:22-23`);
as fontes de baixa também não (`backend/api/src/finance/ledger/ledger.types.ts:22`).

## 2. Decisões

Cada item traz **decisão**, **motivo** e **como testar**.

### 2.1 Dono de cada fato

- **Decisão.**

  | Fato | Dono | Quem grava | Quem só lê |
  |---|---|---|---|
  | Documento fiscal, estado, chave, protocolo, XML | F4 | `fiscal/issuance`, `fiscal/events` | F3 (pelo id) |
  | Tributo destacado e tributo retido **calculado** (valor, base, regra) | F4 | snapshot do motor (ADR-0004 §2.6) | F3 (pelo valor informado na porta) |
  | Título, parcela, vencimento | F3 | `FinanceLedgerService` | F4 (pela porta) |
  | Dedução por retenção no título (efeito financeiro) | F3 | `finance/withholding` (H4), chamado pela F4 | F4 |
  | Baixa, liquidação, conciliação, estorno de baixa | F3 | `FinanceLedgerService`, conciliação | F4 (pelo evento) |
  | Efeito financeiro da devolução (abatimento ou crédito) | F3 | `finance/returns` (H4), chamado pela F4 | F4 |
  | Vínculo nota × liquidação (conferência) | F4 | `fiscal/settlement` (H4), recalculado por evento da F3 | F3 e telas |
  | Classificação contábil (débito/crédito) | F8 | — | — |

  A F4 **nunca** escreve em `fin_*`; a F3 **nunca** calcula imposto. Cada lado chama o outro só por porta ou evento.
- **Motivo.** Plano §18.14; risco 5 do plano da F4 (duas fontes da verdade).
- **Como testar.** Estático na H4: nenhum arquivo em `backend/api/src/fiscal/` importa `finance/ledger/ledger.repository`
  nem escreve SQL em `fin_*`; nenhum arquivo em `backend/api/src/finance/` importa `fiscal/tax-engine`.

### 2.2 Retenções na fonte (ISS retido, IRRF, PIS/COFINS/CSLL, INSS)

- **Decisão.**
  - **Quando:** na mesma transação em que a nota passa a `autorizada` (só com protocolo da fonte), a F4 chama, para
    cada tributo retido do snapshot (linhas `withheld = true`, ADR-0004 §2.6) e cada parcela:
    ```ts
    // backend/api/src/finance/withholding (H4); tipos compartilhados no contrato
    export const FISCAL_FINANCE_CONTRACT_VERSION = 'fiscal-finance-contract:v1';
    export type WithholdingKind = 'iss' | 'irrf' | 'pis_retido' | 'cofins_retido' | 'csll' | 'inss'; // subconjunto de TAX_KINDS (C1)
    export interface FinanceWithholdingPort<Tx> {
      openInstallments(tx: Tx, scope: FinanceScope, input: { financeDocumentId: string }):
        Promise<Array<{ installmentId: string; openCents: number; dueDate: string }>>;
      recordWithholding(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; installmentId: string;
        kind: WithholdingKind; amountCents: number; factDate: string }): Promise<{ settlementId: string; replayed: boolean }>;
      reverseWithholding(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; reason: string }):
        Promise<{ reversed: number }>;
    }
    ```
    (O escopo vai como em todo serviço da F3, `FinanceScope`; a assinatura do plano,
    `recordWithholding(tx, { fiscalDocumentId, installmentId, kind, amountCents, factDate })`, fica igual nos campos.)
  - **Repartição entre parcelas:** o total retido de cada tributo é repartido pelas parcelas **abertas** do título
    proporcionalmente ao aberto de cada uma, com `allocateProportionally` (`backend/shared/src/money.ts:170-194`, maior
    resto). Título de uma parcela: tudo nela. Função pura da F4 (`fiscal/settlement`), com teste.
  - **O que a F3 grava:** uma **baixa sem caixa** de fonte nova `retencao` (acréscimo em `SETTLEMENT_SOURCES`,
    `ledger.types.ts:22`), **sem conta bancária**, que quita principal da parcela no valor retido. No razão ela lança
    **só competência**, com sinal de dedução (receber: negativo; pagar: positivo), na data `factDate`, na categoria de
    sistema nova `impostos_retidos` ("Impostos retidos na fonte", grupo `deducoes`; acréscimo em
    `backend/api/src/finance/setup/default-chart.ts:27-49`). **Nenhuma linha de caixa**: não mexe no saldo de conta nem
    no fluxo de caixa realizado. O razão hoje lança caixa em toda baixa (`ledger-postings.ts:8-23`); a H4 acrescenta o
    ramo da baixa sem caixa e libera `bank_account_id` nulo **só** para essa fonte.
  - **Evento:** `finance.withholding.recorded` (tipo novo, `typeVersion` 1, domínio `finance`, criado pela H3), com uma
    linha `role: 'retencao'`, `basis: 'competencia'`, `ledgerEntryId` da linha do razão e `refs` com `fiscalDocumentId`,
    `taxKind`, `settlementId`, `installmentIds`. Por ter `basis`, entra no invariante 2 da ADR-0003 (soma das linhas =
    razão). **Não confundir** com `tributo_retido` do evento fiscal `fiscal.document.authorized` (H3), que é
    informativo (`basis: null`, fora do razão).
  - **Idempotência:** id da baixa = `deterministicUuid('dz23:fin-withholding:v1', [tenant, empresa, fiscalDocumentId,
    installmentId, kind])`. Repetir → `replayed: true`, sem gravar de novo. Mesmo id com outro valor →
    `409 FINANCE_WITHHOLDING_CONFLICT` (é bug; falha fechada).
  - **Aberto insuficiente:** se a soma retida for maior que o aberto do título → `409 FINANCE_WITHHOLDING_EXCEEDS_OPEN`,
    **nada** é gravado (todas as retenções da nota na mesma transação) e a nota fica com a marca
    "retenção pendente de conferência" (estado do vínculo, §2.3). Nunca valor negativo, nunca parcela "paga a mais".
  - **Nota sem título** (nota manual, título ainda não criado): retenção fica "pendente de conferência", sem chamada.
  - **Notas recebidas** (empresa é a tomadora e retém do fornecedor): mesma porta, direção `pagar` (reduz o título do
    fornecedor). A obrigação de **recolher** o retido (guia, código de receita, vencimento) **não** é criada
    automaticamente na v1: aparece como pendência "retenção a recolher", porque prazo e forma são lei —
    **a confirmar na fonte oficial (K1)**.
- **Motivo.** Plano §18.14 ("valor bruto, retenções… valor líquido recebido"); risco 5 (retenção que não reduz o
  esperado do título). A linha de competência faz as duas bases fecharem no mesmo valor quando o título é quitado
  (competência = bruto − retido = caixa recebido), mantendo o fechamento por título da F3.
- **Exemplo (SINTÉTICO — alíquotas de configuração de teste, não lei).** NFS-e de R$ 1.000,00, uma parcela, ISS retido
  SINTÉTICO 5 % e IRRF retido SINTÉTICO 1,5 %:

  | Passo | Conta | Parcela aberta | Razão (competência / caixa) | Evento |
  |---|---|---|---|---|
  | Título da venda (já existe na F3) | — | 100.000 | competência +100.000 (serviços) | `finance.document.created` +100.000 |
  | Nota autorizada: ISS retido | `taxOf(100000, 50000)` = **5.000** | 95.000 | competência −5.000 (`impostos_retidos`) | `finance.withholding.recorded` −5.000 |
  | Nota autorizada: IRRF retido | `taxOf(100000, 15000)` = **1.500** | 93.500 | competência −1.500 | `finance.withholding.recorded` −1.500 |
  | Cliente paga o líquido | — | 0 (paga) | caixa +93.500 | `finance.settlement.created` +93.500 |
  | **Soma** | `expectedNetCents` = 100.000 − 6.500 = **93.500** | | competência **93.500** = caixa **93.500** | |

  Com 3 parcelas (`splitInstallments(100000, 3)` = 33.334 / 33.333 / 33.333, resto na 1ª, `money.ts:197`), o ISS de
  5.000 vira `allocateProportionally(5000, [33334, 33333, 33333])` = **1.667 / 1.667 / 1.666**: os pisos são
  1.666 cada (soma 4.998); os 2 centavos que sobram vão aos maiores restos (70.000 na 1ª; 65.000 empatado na 2ª e na
  3ª, empate → menor índice, a 2ª); soma 5.000.
- **Como testar.** `backend/tests/fiscal-finance-contract.test.ts` (H4):
  `it('retenção reduz o esperado do título e gera finance.withholding.recorded')`; mais (H4):
  `it('retenção maior que o aberto → FINANCE_WITHHOLDING_EXCEEDS_OPEN e nota em conferência')`,
  `it('retenção não mexe no saldo da conta nem no fluxo de caixa realizado')`; integração: DRE por competência com a
  retenção bate com o razão (`differenceCents = 0`); repetir `recordWithholding` → `replayed: true` e um evento só.

### 2.3 Vínculo nota × liquidação (`fiscal_settlement_links`)

- **Decisão.**
  - Uma linha por par (nota, título financeiro), em tabela da F4 com RLS (migração da H4,
    `20261210000950_f4_liquidacao_e_retencoes.sql`). Campos: `fiscal_document_id`, `fin_document_id`, `gross_cents`
    (total da nota; se um título cobre mais de uma nota — venda com produto e serviço — a parte da nota no título),
    `withheld` por tipo (`iss`, `irrf`, `pis_retido`, `cofins_retido`, `csll`, `inss`, em centavos),
    `expected_net_cents` = `gross − Σ withheld`, `settled_cents`, `discount_cents`, `difference_cents` =
    `expected_net − settled`, `state` (`pendente | conferido | divergente`), `reason` (motivo da divergência),
    `last_settlement_id` (referência da baixa), `settled_on` (data de negócio da última liquidação), `split_status` e os
    campos reservados do split (§2.5), `contract_version = 'fiscal-finance-contract:v1'`.
  - `settled_cents` = Σ (principal − desconto) das baixas **com caixa** ativas das parcelas ligadas (multa e juros não
    são valor da nota e ficam fora; a baixa `retencao` também fica fora, porque já está no `expected_net`).
  - **Recalculado** a cada `finance.settlement.created`, `finance.settlement.reversed`, `finance.withholding.recorded`,
    `finance.withholding.reversed` e a cada mudança de estado da nota (autorizada, cancelada, devolvida). A F4 lê esses
    eventos pelo cursor próprio em `accounting_event_cursors` (ADR-0003 §2.3); o recálculo é idempotente (mesmo estado
    de entrada → mesma linha).
  - **Estados:**
    - `conferido`: `difference_cents = 0`.
    - `pendente`: `settled < expected_net` e ainda há parcela aberta (parcelamento em curso, baixa parcial).
    - `divergente`: diferença ≠ 0 **sem** parcela aberta (quitada com desconto, dispensa, cancelamento, renegociação),
      ou `settled > expected_net`, ou nota cancelada com título ativo, ou retenção pendente de conferência. Sempre com
      `reason` (`desconto_concedido`, `pago_a_mais`, `nota_cancelada`, `retencao_pendente`, `titulo_renegociado`,
      `titulo_cancelado`).
  - Repartição do recebido quando um título cobre várias notas: `allocateProportionally` pelo `expected_net` de cada
    nota (soma exata).
- **Motivo.** Plano §18.14: "conciliação entre documento, obrigação, recebimento e recolhimento" e "divergência,
  estorno, devolução e retificação". Risco 5: `differenceCents = 0` ou divergência explicada.
- **Exemplo (SINTÉTICO, mesma nota da §2.2).** Baixa de 93.500 → `settled 93.500`, `difference 0`, **conferido**. Baixa
  de 93.000 com desconto de 500 que quita a parcela → `settled 93.000`, `difference 500`, **divergente**
  (`desconto_concedido`). Baixa parcial de 50.000 com saldo aberto → **pendente** (`difference 43.500`).
- **Como testar.** H4: `it('baixa do líquido esperado deixa o vínculo conferido')`, `it('baixa a menor deixa divergente
  com a diferença')` — lido como baixa a menor **que encerra a parcela**; baixa parcial com parcela aberta fica
  `pendente` (teste a acrescentar: `it('baixa parcial com parcela aberta fica pendente')`). Estorno da baixa volta o
  vínculo ao estado anterior; repetir o mesmo evento não muda a linha.

### 2.4 Devolução, cancelamento e estorno

- **Decisão.**
  - **Cancelamento da nota** (só com protocolo do evento de cancelamento, tarefa E1): na mesma transação, a F4 chama
    `reverseWithholding(tx, scope, { fiscalDocumentId, reason })`; a F3 estorna cada baixa `retencao` da nota (as linhas
    de competência voltam com sinal trocado) e grava `finance.withholding.reversed` com `reversalOf` apontando para o
    `finance.withholding.recorded` original (tipo de estorno: a H3 o inclui em `ACCOUNTING_REVERSAL_TYPES`,
    `accounting-event.ts:66`). Cancelar a nota **não** cancela o título: a venda pode ser refaturada. O vínculo vai a
    `divergente` (`nota_cancelada`) enquanto o título estiver ativo, e a tela mostra "nota cancelada com título em
    aberto — avalie cancelar o título ou emitir outra nota".
  - **Estorno da baixa** (`finance.settlement.reversed`) não cancela nota (regra da H2): o vínculo é recalculado e, se
    a emissão automática estiver ligada, nasce a pendência "avalie cancelar ou devolver".
  - **Devolução** (nota de devolução autorizada, tarefa E4): a F4 chama
    ```ts
    export interface FinanceReturnPort<Tx> {
      recordReturn(tx: Tx, scope: FinanceScope, input: { fiscalDocumentId: string; originalDocumentId: string;
        amountCents: number; factDate: string }): Promise<{ outcome: 'abatimento' | 'credito_cliente' | 'misto'; replayed: boolean }>;
    }
    ```
    com `amountCents` = valor total da nota de devolução (o que volta ao cliente) e `factDate` = fato gerador da
    devolução. Idempotente por `deterministicUuid('dz23:fin-return:v1', [tenant, empresa, fiscalDocumentId])`.
  - **A regra financeira da devolução é da F3** e entra como **proposta** na H4 (registrada como `Ruling`; se o
    contador discordar, vira pendência da dona). Proposta desta ADR:
    1. Se o título da venda original tiver parcela aberta: **abatimento** por baixa sem caixa de fonte `devolucao`
       (mesmo mecanismo da §2.2), até o aberto, com competência na categoria `devolucoes` ("Devoluções e
       cancelamentos", grupo `deducoes`, `default-chart.ts:34`).
    2. O que passar do aberto (ou tudo, se o título já foi pago): **crédito do cliente** como **título a pagar** ao
       cliente (origem nova `nota_fiscal`, categoria `devolucoes`), que a pessoa quita devolvendo o dinheiro ou usa
       depois. `outcome = 'misto'` quando houver as duas partes.
    - **Divergência consciente do texto do plano:** a H4 do plano sugere o crédito como "pagamento sem título"
      (`payment.unapplied.received`). Esse tipo registra **dinheiro que entrou** numa conta (ADR-0003 §2.4); usá-lo para
      um crédito sem dinheiro poria no saldo um valor que não entrou. Por isso a proposta é um título a pagar. A H4
      confere e registra a escolha.
  - **Retificação** (nota complementar, carta de correção): complementar que aumenta valor segue o caminho da nota
    nova (título complementar pela origem); CC-e não muda valor e não chama a F3.
- **Motivo.** Plano §18.14 ("divergência, estorno, devolução e retificação"); risco 5 ("devolução sem estorno").
- **Como testar.** `fiscal-finance-contract.test.ts`: `it('cancelar a nota reverte a retenção')`. H4:
  `it('devolução com parcela aberta abate; sem parcela vira crédito')`. E4: `it('devolução autorizada chama recordReturn
  uma vez')`. A acrescentar na H4: `it('cancelar a nota não cancela o título e deixa o vínculo divergente')`,
  `it('crédito de devolução não mexe no saldo da conta')`.

### 2.5 Split payment (só contrato)

- **Decisão.**
  ```ts
  export type SplitPaymentStatus = 'nao_aplicavel' | 'pendente_norma';
  export interface SplitPaymentReserved {
    splitStatus: SplitPaymentStatus;
    segregatedIbsCents: null;   // reservado: sempre nulo na v1
    segregatedCbsCents: null;   // reservado: sempre nulo na v1
    splitReference: null;       // reservado: referência da liquidação segregada; sempre nula na v1
  }
  ```
  - Nenhuma segregação, alíquota, momento, responsável ou cronograma é inferido. O valor esperado e o conferido do
    vínculo **não mudam** por causa do split na v1.
  - **Qual estado:** a data de início da obrigação é uma regra versionada com fonte (ADR-0004 §2.2), não código. Sem ato
    publicado e capturado pela K1, toda linha nasce `pendente_norma` (não se afirma "não se aplica" sem norma); quando
    a K1 trouxer o ato com a vigência, as linhas com fato gerador antes dela ficam `nao_aplicavel` e as demais
    `pendente_norma` até a F9 implementar a segregação. `nao_aplicavel` só com ato que o diga.
  - Os campos são colunas nulas com `CHECK (... IS NULL)` na v1; tirar o `CHECK` exige `fiscal-finance-contract:v2`.
  - **Fontes a acompanhar** (todas **a confirmar na fonte oficial (K1)**; estado em 09/12/2026):

    | Fonte | Estado |
    |---|---|
    | LC 214/2025 — trecho do recolhimento na liquidação financeira (pista: capítulo do split, arts. 31–35, não conferidos) | `NAO_LOCALIZADO` (K1) |
    | Regulamento do IBS e da CBS (decreto/ato conjunto) sobre o split | `NAO_LOCALIZADO` (K1) |
    | Documentação técnica da plataforma de recolhimento na liquidação (RFB/Comitê Gestor do IBS) e leiautes para PSPs | `NAO_LOCALIZADO` (K1) |
    | Atos do Comitê Gestor do IBS sobre segregação e compensação | `NAO_LOCALIZADO` (K1) |
    | Pistas da referência `necessidades-dono-contador-bpo-2026-11-30.md` §4 (LC 227/2026, Decreto 12.955/2026, Ato Conjunto RFB/CGIBS nº 2/2026, Ajuste SINIEF 14/2026) | **secundária — não usar como fonte**; entram só se a K1 achar o ato no site oficial |

- **Motivo.** Plano §18.14 ("os campos e regras definitivos dependem de fonte legal/técnica oficial… não antecipar") e
  decisão 10 do plano da F4 (conciliação do split é da F9).
- **Como testar.** `fiscal-finance-contract.test.ts`: `it('split fica pendente_norma e não muda valor')`. Estático na
  migração da H4: `segregated_*` e `split_reference` com `CHECK IS NULL`. Teste a acrescentar: sem regra de início do
  split carregada, nenhuma linha é `nao_aplicavel`.

### 2.6 Versionamento do contrato

- **Decisão.** `fiscal-finance-contract:v1` vale para as portas, o vínculo e os eventos `finance.withholding.*`
  (`typeVersion` 1). Campo novo opcional não muda versão. Mudança incompatível (campo obrigatório novo, mudança de
  sentido, split com valor) → `v2`, implementada **nos dois lados** na mesma onda, com a v1 lida até não haver vínculo
  aberto nela. Cada linha do vínculo guarda a versão que a gerou; o consumidor recusa versão desconhecida
  (`FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED`), como o `AccountingEvent` (ADR-0003 §2.2).
- **Motivo.** As regras do split e das retenções vão mudar com atos novos; sem versão, uma mudança quebraria
  conferências antigas.
- **Como testar.** H4: vínculo com versão desconhecida → erro; a constante é a mesma nos dois lados (teste de
  igualdade).

### 2.7 Erros do contrato

| Código | HTTP | Quando | Próxima ação na mensagem |
|---|---|---|---|
| `FINANCE_WITHHOLDING_EXCEEDS_OPEN` | 409 | retido > aberto do título | "Confira o título e as baixas; a retenção ficou pendente de conferência." |
| `FINANCE_WITHHOLDING_CONFLICT` | 409 | mesma retenção com outro valor | erro interno: alerta, nada gravado |
| `FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED` | 409 | versão desconhecida no vínculo | erro interno |

## 3. Alternativas rejeitadas

| Alternativa | Por que não |
|---|---|
| Título nascer já pelo líquido (bruto − retido) | Perde o bruto da receita na competência e a prova do que foi retido; a nota pode ser emitida depois do título. |
| Retenção como baixa com caixa numa "conta de impostos" | Inventa saldo numa conta que não existe; o fluxo de caixa realizado ficaria errado. |
| Retenção só no evento fiscal, fora do razão | O título nunca fecha (aberto = retido) e competência ≠ caixa para sempre. |
| A F4 baixar o título direto | Duas fontes da verdade (risco 5); a F3 é a dona da baixa. |
| Crédito de devolução como pagamento sem título | Registra dinheiro que não entrou (§2.4). |
| Segregar IBS/CBS do split por estimativa | Regra não publicada (Plano §18.14). |

## 4. Consequências

- A H3 cria os tipos `finance.withholding.recorded` e `finance.withholding.reversed` (este em
  `ACCOUNTING_REVERSAL_TYPES`) e o papel `retencao` com `basis: 'competencia'` nesses eventos; a H4 não edita
  `accounting-event.ts`.
- A H4 acrescenta: fontes de baixa `retencao` e `devolucao`, origem `nota_fiscal` (e `nota_recebida`, plano da H4), a
  categoria de sistema `impostos_retidos`, o ramo "baixa sem caixa" em `ledger-postings.ts` e `bank_account_id` nulo só
  para essas fontes.
- A F8 recebe as retenções com o `taxKind` em `refs` e decide a classificação contábil (ISS retido como dedução;
  IRRF e contribuições retidas como antecipação a compensar — leitura usual, **a confirmar com o contador e na fonte
  oficial (K1)**). A categoria gerencial `impostos_retidos` no grupo `deducoes` é simplificação da DRE gerencial.
- O consumidor `fiscal` do cursor de eventos (H2) passa a ter duas tarefas: emissão automática e recálculo do
  vínculo (pode ser um consumidor só ou dois nomes de cursor; decisão da H2/H4).

## 5. Pontos a confirmar na fonte oficial (K1)

| # | Ponto | Usado em |
|---|---|---|
| K1-A4-01 | Retenções na NFS-e: tributos, alíquotas, limites e dispensas (pistas: LC 116/2003 art. 6º para ISS; Lei 10.833/2003 arts. 30–36 para PIS/COFINS/CSLL; regulamento do IR para IRRF; Lei 8.212/1991 art. 31 para INSS — nenhuma conferida) | §2.2, C3 |
| K1-A4-02 | Prazo e forma de recolhimento do retido pelo tomador (guia, código de receita) | §2.2 (notas recebidas) |
| K1-A4-03 | Regra de imposto da devolução (alíquota da nota original ou a vigente na devolução) | §2.4, E4 |
| K1-A4-04 | Split payment: trecho da LC 214/2025, regulamento, documentação técnica, vigência | §2.5 |
| K1-A4-05 | Classificação das retenções (dedução × antecipação) — também do contador | §4 |

## 6. Decisões tomadas em autonomia (com custo se erradas)

| Decisão | Custo se errada |
|---|---|
| Retenção = baixa sem caixa com linha de competência em `impostos_retidos` (grupo `deducoes`) | DRE gerencial mostra antecipação (IRRF/CSRF) como dedução; a F8 corrige pela regra contábil; trocar o grupo da categoria é uma linha. |
| Repartição proporcional do retido entre parcelas abertas | Se o tomador reter tudo na 1ª parcela, o vínculo de cada parcela fica divergente e explicável; a troca é uma função pura na F4. |
| `pendente_norma` como padrão sem ato (nunca `nao_aplicavel` por suposição) | A tela mostra "aguardando norma" em notas que talvez nunca tenham split; custo de comunicação, não de valor. |
| Crédito de devolução como título a pagar ao cliente (diverge do texto do plano) | Se a dona preferir outro modelo, a H4 muda só `finance/returns`; o contrato (porta) não muda. |
| Cancelar a nota não cancela o título | A pessoa precisa decidir o título à mão (pendência visível). |
| `settled_cents` = principal − desconto das baixas com caixa (sem multa e juros) | Se o contador quiser conferir o caixa bruto, muda o cálculo do vínculo, não a porta. |

## Adendo R-F4-18 — ambiente da nota e efeito financeiro (FIX-O8, 11/12/2026)

**Decisão.** Só gera efeito financeiro (título, abatimento da devolução, retenção na fonte, vínculo nota × liquidação) a nota
em `producao` ou em `simulacao`. Nota em `homologacao` **nunca** gera efeito financeiro. Ambiente desconhecido também não gera
(falha fechada).

**Por quê.** `simulacao` é como o DZ23 opera enquanto não há a credencial real do emissor: o fluxo inteiro (venda → nota →
financeiro) precisa funcionar ponta a ponta nesse modo. `homologacao` é o teste junto à SEFAZ/prefeitura, sem valor fiscal: uma
nota de teste não pode mexer no dinheiro da empresa.

**Regra única.** `generatesFinancialEffect(environment)` em `backend/api/src/fiscal/issuance/financial-effects.ts`
(`FINANCIAL_EFFECT_ENVIRONMENTS = ['producao', 'simulacao']`), usada pelos três caminhos:

| Caminho | Onde | Homologação |
|---|---|---|
| Devolução autorizada que abate no financeiro (§2.4) | `fiscal/events/returns/return-origin.ts` (`returnFinanceEffects`) | não chama a F3 |
| Retenção e vínculo nota × liquidação (§2.2, §2.3) | `fiscal/settlement/settlement-link.service.ts` (e o espelho em memória; o SQL de `documentsOfSale` filtra o mesmo conjunto) | retenção `ignorada`, sem vínculo |
| Conta a pagar da nota recebida (F4-F3) | `fiscal/received/payable-suggestion.service.ts` | 409 `FISCAL_RECEIVED_PAYABLE_HOMOLOGATION`; a sugestão avisa |

**Ambiente da nota recebida.** É a coluna `environment` da própria `fiscal_received_documents`, gravada na captura com o
ambiente da fonte (emissor/conexão) que entregou a nota — a nota não herda o ambiente do estabelecimento na hora de lançar.

**Testes.** Os três ambientes nos três caminhos: `tests/fiscal-finance-contract.test.ts` (devolução e liquidação, e a checagem de
que nenhum dos arquivos compara o ambiente à mão) e `tests/fiscal-received-payable.test.ts` (conta a pagar, serviço e rota);
no Postgres, `tests/f4-recebida-a-pagar.integration.test.ts`.

### Complemento FIX-O9 (item 4, 11/12/2026) — simulação nunca em produção

**Condição de segurança.** Gerar efeito financeiro com a nota de `simulacao` só é seguro porque um deploy de produção **nunca**
roda simulador fiscal. Isso é garantido e provado em três camadas:

1. **Subida.** `NODE_ENV=production` com `FISCAL_SIMULATOR=on` (Focus) é recusado por `loadEnv`
   (`FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION`); com `OPEN_NOTAS_BR_MODE=simulador` (open_notas_br), também
   (`OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION`); sem o modo declarado, produção resolve `none` (nunca simulador). O único
   caminho que produz o ambiente `simulacao` é o emissor em modo simulador (`providers/registry.ts`, `isSimulator`).
2. **Registro de emissores.** Quem montar os emissores sem passar pelo `loadEnv` (worker, script) também recebe a recusa: cada
   fábrica do registro falha com o código `*_SIMULATOR_FORBIDDEN_IN_PRODUCTION` em produção.
3. **Defesa em profundidade.** `generatesFinancialEffect('simulacao')` só devolve verdadeiro com o processo **fora** de
   produção. Em produção, uma nota `simulacao` (dado que não devia existir) **nunca** gera efeito financeiro e registra log de
   erro estruturado (`event: fiscal_simulation_in_production`); o filtro do banco (`documentsOfSale`) usa
   `financialEffectEnvironments()`, que em produção é só `['producao']`.

**Testes.** `tests/f4-producao-recusa-simulador.test.ts` (as três camadas, com o controle fora de produção) e
`tests/f3-producao-recusa-simulador.test.ts` (provedores da F3).
