# ADR-0002 — Datas: evento em UTC, data de negócio, competência, vencimento e fuso

- **Status:** aceito. Formaliza o que está implementado e registra as lacunas (09/12/2026, F3-PRE).
- **Base:** HEAD `89ae438c` (`dz23/f3-financeiro-bancos-cobranca`).
- **Normas de referência:** Plano Mestre V3.1 §4.1 item 13 e §18.9 ("datas de evento em UTC, data de negócio,
  competência e fuso por estabelecimento"); §18.11 (estabelecimentos); GOAL V3.2 §9 ("competência, vencimento, baixa e
  liquidação como conceitos distintos").

## 1. Contexto

O financeiro mistura cinco tipos de data que não podem ser confundidos: o **instante** em que algo foi gravado ou
recebido, o **dia do fato** (pagamento, extrato, transferência), a **competência** (mês a que a receita ou despesa
pertence), o **vencimento** (com o calendário bancário) e o **"hoje"** de negócio, que depende do fuso. Um erro comum é
gravar 23h de São Paulo como o dia seguinte (em UTC já é outro dia). A F3 tratou isso nas ondas 0–6; esta ADR registra
as regras e o que falta.

## 2. Decisão (o que vale)

### 2.1 Os conceitos e o tipo de cada um

| Conceito | Tipo no banco | Tipo no TS/API | Exemplos | Arquivo:linha |
|---|---|---|---|---|
| **Instante do evento ou do registro** (quando foi gravado, recebido, expira) | `timestamp with time zone` (guardado em UTC) | `Date` / texto ISO-8601 com `Z` | `created_at`, `updated_at`, `cancelled_at`, `received_at` do aviso do provedor, `consent_expires_at` | `backend/api/src/finance/ledger/ledger.schema.ts:15`, `:86`; `backend/api/src/database/migration/scripts/20261203000500_f3_conexoes_e_webhooks.sql:81`, `:150` |
| **Data de negócio do fato** (dia em que o dinheiro se moveu) | `date` (sem fuso) | texto `AAAA-MM-DD` (`date(..., { mode: 'string' })`) | `paid_on` da baixa, `transfer_date`, `posted_on` do extrato, `entry_date` do razão | `20261203000300_f3_titulos_e_razao.sql:220`, `:260`, `:288`; `20261203000400_f3_extratos.sql:92`; `ledger.schema.ts:112` |
| **Competência** | no título: `competence_date date`; no razão: coluna gerada `competence` = `AAAA-MM` de `entry_date` | `competenceDate` (`AAAA-MM-DD`); competência mensal por `competenceOf` (`AAAA-MM`) | DRE por competência agrupa pelo mês | `20261203000300_f3_titulos_e_razao.sql:94`, `:289`; `backend/shared/src/recurrence.ts:110-113` |
| **Vencimento** | `due_date date` (parcela) | `dueDate` `AAAA-MM-DD` | parcela, desconto até `discount_until` | `20261203000300_f3_titulos_e_razao.sql:160`; `ledger.schema.ts:76-79` |
| **"Hoje" de negócio** | `pg_catalog.timezone('America/Sao_Paulo', now())::date` | `businessToday()` → `AAAA-MM-DD` em `America/Sao_Paulo` | atraso, vencidos, agenda da régua, padrões de provisão | `backend/shared/src/finance.ts:87-89`, `:116-120`; SQL em `20261203000200_f3_cadastros_financeiros.sql:444`, `20261203000700_f3_dre_gerencial.sql:265`, `20261203001600_f3_regua.sql:385` |

Regras:

1. **Instante sempre em UTC** (`timestamptz`); nunca `timestamp` sem fuso. A conversão para o dia de negócio é
   explícita, com o fuso nomeado (`AT TIME ZONE 'America/Sao_Paulo'`, `Intl.DateTimeFormat` com `timeZone`).
   Exemplo de filtro por dia: `backend/api/src/payments/charges/charges.repository.ts:386-387`.
2. **Dia de negócio é `date` puro** e anda como texto `AAAA-MM-DD`. Aritmética de dias usa ano/mês/dia em UTC, nunca
   `Date` local (`backend/shared/src/banking-calendar.ts:4-5`, `:88-103`; `finance.ts:158-164`).
3. **Competência ≠ vencimento ≠ baixa.** O título nasce com a competência; o razão grava uma linha de competência na
   data de competência e linhas de caixa na data da baixa (`backend/api/src/finance/ledger/ledger-postings.ts:8-23`).
   Saldo e fluxo leem a base `caixa`; a DRE lê a base pedida. Liquidação só com evidência: a baixa por cobrança exige a
   reconsulta do provedor (ledger F3, Ruling K1/E5).
4. **Arquivo de extrato:** o instante do OFX com fuso vira dia de negócio em São Paulo (`backend/shared/src/ofx.ts:66`).
5. **Rotinas do worker:** hora mínima em `America/Sao_Paulo` (`backend/api/src/scheduler/finance-worker.runtime.ts:46`,
   `:148-150`); janela da régua no mesmo fuso (`backend/api/src/dunning/dunning.service.ts:92-98`).

### 2.2 Calendário bancário (tarefa A2)

- Sem expediente bancário em sábado, domingo e feriados nacionais: fixos 1/1, 21/4, 1/5, 7/9, 12/10, 2/11, 15/11,
  25/12 e 20/11 desde 2024 (Lei 14.759/2023); móveis pela Páscoa: Carnaval (segunda e terça), Sexta-feira Santa e Corpus
  Christi (`backend/shared/src/banking-calendar.ts:6-10`, `:31-48`).
- Quarta-feira de cinzas e feriados estaduais e municipais **não** entram (`banking-calendar.ts:9-10`).
- Vencimento em dia sem expediente pode ser pago no próximo dia útil sem multa nem juros (`finance.ts:148-156`). Se
  pago depois disso, os juros contam do **vencimento original** e a carência só adia a multa (`finance.ts:91-114`;
  Ruling A2 no ledger).
- "Vencido" = em aberto com vencimento até o último dia cujo próximo dia útil é anterior a hoje
  (`backend/api/src/finance/ledger/ledger.types.ts:693-698`).

### 2.3 Fuso

Hoje existe **um fuso só para todo o produto**: `America/Sao_Paulo`, escrito no código e no SQL (lista na §2.1). Não
existe fuso por empresa nem por estabelecimento: `public.companies` não tem coluna de fuso
(`20261128100000_baseline_dz23_v1.sql:1339-1347`). `dz23_api.users.timezone` existe (`:1475`) mas não é usado em regra
de negócio. O Brasil não tem horário de verão desde 2019; o banco de fusos IANA do Node e do Postgres cuida disso.

## 3. Conformidade

| Exigência (Plano §18.9 / §4.1-13) | Situação | Prova |
|---|---|---|
| Datas de evento em UTC | **Conforme** (`timestamptz` em toda tabela nova) | migrações `2026120300*` |
| Data de negócio separada do instante | **Conforme** (`date` + `businessToday`) | §2.1 |
| Competência separada de vencimento e baixa | **Conforme** | `20261203000300_f3_titulos_e_razao.sql:94,160,220,288-289`; `tests/finance-ledger-postings.test.ts` |
| Fuso por estabelecimento | **Não conforme** (D-01, D-02) | §2.3 |
| Calendário bancário | **Conforme** no nível nacional; parcial para praças locais (D-03) | `tests/banking-calendar.test.ts` |

## 4. Lacunas

| ID | Severidade | Lacuna | Prova | Encaminhamento |
|---|---|---|---|---|
| D-01 | MÉDIO | Fuso fixo `America/Sao_Paulo`. Empresas em fusos diferentes (AM, MT, MS, RO, RR, AC, Fernando de Noronha) têm o "hoje", o atraso, a janela da régua (8h–20h) e a hora do worker deslocados de 1 a 2 horas. Perto da meia-noite, um título pode virar "vencido" um dia antes, e a régua pode mandar mensagem fora do horário local. | `finance.ts:87-89`; SQL nas 3 migrações citadas; `dunning.service.ts:92-98`; `finance-worker.runtime.ts:148-150` | Tarefa **F3-FUSO** (antes da onda 7): coluna `timezone` (IANA, padrão `America/Sao_Paulo`) na empresa (e depois no estabelecimento); `businessToday(now, tz)`; funções SQL recebem o fuso da empresa; régua e worker por empresa. O `AccountingEvent` já leva `timezone` (ADR-0003). |
| D-02 | MÉDIO | Não existe a entidade **estabelecimento/filial** (Plano §18.11). Hoje é tenant → empresa. O fuso, a praça bancária e o CNPJ da filial não têm onde morar. | `public.companies` (baseline `:1339-1347`); nenhuma tabela de estabelecimento | Decidir na F4 (ADR de estabelecimento, com CNPJ alfanumérico). Na F3, o `AccountingEvent` reserva `establishmentId` (nulo). |
| D-03 | BAIXO | Feriados estaduais e municipais fora do calendário. Boleto que vence em feriado da praça pode ser cobrado com multa pelo DZ23 quando o banco aceitaria sem encargo no dia seguinte. A lista oficial de feriados bancários (FEBRABAN) não foi conferida. | `banking-calendar.ts:9-10` | Validar a regra com a FEBRABAN e com o parceiro escolhido (PEND-14). Se for preciso, calendário por praça na F4/F5. |
| D-04 | MÉDIO (crítico para F8) | Não há fechamento ou trava de período na F3. O estorno usa a data da baixa original, então um mês "fechado" pode mudar (Ruling B3). Para a contabilidade (F8) o estorno precisa poder ser lançado no período aberto, com referência ao fato original. | ledger F3, Ruling B3 (`.superpowers/sdd/2026-12-03-F3-financeiro-bancos-cobranca/progress.md:59`) | O `AccountingEvent` separa `occurredOn` (data do fato) de `recordedAt` (instante do registro). A F8 decide o período contábil pelo fechamento. Trava de período do financeiro: PEND-15. |
| D-05 | INFORMATIVO | A competência do título é um dia (`competence_date date`); a DRE usa só o mês. É uma escolha consciente (permite filtrar por dia). Regra: a competência contábil é o mês de `competence_date`. | `20261203000300_f3_titulos_e_razao.sql:94`; `:289` | Documentado. |
| D-06 | INFORMATIVO | Instante informado pelo provedor (ex.: hora do pagamento) × instante de recebimento do aviso: a baixa usa o dia do pagamento informado pelo provedor; o aviso guarda `received_at`. Não há coluna separada de "data de conhecimento" para retificações. | `20261203000500_f3_conexoes_e_webhooks.sql:150` | O `AccountingEvent` guarda os dois (`occurredOn`, `recordedAt`) e a causa (`causationId` = id do aviso). |

## 5. Consequências

- Para relatórios e para a contabilidade, o dia que vale é a data de negócio (`date`), não o instante. O instante serve
  para trilha, ordenação e prazo.
- Qualquer código novo que precise de "hoje" usa `businessToday()` (ou o SQL equivalente) e, depois da F3-FUSO, passa o
  fuso da empresa. Proibido `new Date().toISOString().slice(0, 10)` em regra de negócio. Hoje esse padrão aparece em
  `financeFactDate` da LGPD, onde só é usado como reserva quando não há data válida
  (`backend/api/src/privacy/subject-requests/party-anonymizer.ts:144-148`); a F3-GUARDA troca por `businessToday()`.

## 6. Testes que provam esta ADR

`backend/tests/banking-calendar.test.ts`, `backend/tests/money-f3.test.ts`, `backend/tests/finance-charges.test.ts`,
`backend/tests/ofx-parser.test.ts`, `backend/tests/cash-flow-service.test.ts`, `backend/tests/dre-service.test.ts`,
`backend/tests/dunning-service.test.ts`, `backend/tests/finance-worker-runtime.test.ts`.
