# ADR-0002 — Datas: evento em UTC, data de negócio, competência, vencimento e fuso

- **Status:** aceito. Formaliza o que está implementado e registra as lacunas (09/12/2026, F3-PRE). Atualizado pela
  F3-FUSO (09/12/2026): fuso de negócio por empresa (D-01 resolvida; §2.3).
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
| **"Hoje" de negócio** | `public.companies.timezone` (IANA, padrão `America/Sao_Paulo`; migração `20261203001799`) | `businessToday(now, fusoDaEmpresa)` → `AAAA-MM-DD` (função única em `backend/shared/src/business-date.ts`) | atraso, vencidos, cobrança, agenda e janela da régua, hora do worker | `backend/shared/src/business-date.ts`; `backend/api/src/companies/business-time-zone.ts` (leitura do fuso na transação, RLS da empresa) |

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
4. **Arquivo de extrato:** o instante do OFX com fuso vira dia de negócio em São Paulo (`backend/shared/src/ofx.ts:66`;
   o mesmo no Open Finance). É o dia do banco, de propósito, também para empresa em outro fuso: o extrato do DZ23 tem de fechar
   com o do banco, dia a dia (`backend/tests/extrato-virada-do-mes.test.ts`).
5. **Rotinas do worker (F3-FUSO):** cada empresa roda no relógio dela: `notBeforeHour` é hora LOCAL, a rodada recebe
   `ctx.timeZone` e `ctx.today`, e a rotina diária (`oncePerBusinessDay`: DDA às 7h, Pix Automático às 9h) roda uma vez
   por dia de negócio da empresa, a partir da meia-noite local dela (`backend/api/src/scheduler/finance-worker.runtime.ts`).
   A janela da régua (8h–20h, segunda a sábado) é conferida no fuso da empresa (`backend/api/src/dunning/dunning.service.ts`).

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

### 2.3 Fuso (F3-FUSO)

- **Onde mora:** `public.companies.timezone text NOT NULL DEFAULT 'America/Sao_Paulo'`, com
  `companies_timezone_check CHECK (dz23_private.is_business_time_zone(timezone))`: só nome IANA `Área/Lugar` que o
  Postgres conhece (recusa `BRT`, `-03`, `UTC-3` — o POSIX inverte o sinal — e nome inventado). Toda empresa existente
  ficou em `America/Sao_Paulo` (nada mudou até alguém escolher). Migração `20261203001799_f3_fuso_empresa.sql` + `down/`
  (recusa se houver empresa fora do padrão; conferência à prova de RLS).
- **Como se escolhe:** configuração da empresa (`PATCH /api/companies/:id/settings`, campo `businessTimezone`, exige
  `settings.edit`; a troca vai para a trilha). Tela e OpenAPI: junção (evidencias/F03/FUSO/juncoes.md).
- **Função única:** `businessToday(now, fuso)` / `businessDateOf(instante, fuso)` / `localTimeOf` / `zonedInstant` /
  `msUntilNextBusinessDay` em `backend/shared/src/business-date.ts`; `finance.ts#businessToday` delega a ela. O relógio
  é sempre passado por quem chama (injetável nos testes). Fuso desconhecido → `BUSINESS_TIME_ZONE_INVALID` (falha
  fechada; nunca cai em São Paulo em silêncio).
- **Quem usa o fuso da empresa:** títulos (lista de vencidos, devido hoje, sugestão de categoria), razão (`occurredOn`
  e, desde a F3-FIX9, o `timezone` dos eventos contábeis; competência da renegociação), guarda LGPD e expurgo (F3-FIX9,
  migração 001801: `dz23_private.privacy_business_date` no fato de referência, no prazo do Pix Automático/DDA e no "hoje"
  do expurgo), rotina `lgpd-expurgo-guarda` (uma vez por dia de negócio), repositórios do razão (corte de vencidos sem "hoje" dado),
  cobranças (devido hoje, reemissão, filtro por dia), régua (planejamento, janela, dia do despacho, filtro por dia),
  fluxo de caixa (vencido/previsto), recorrências, lotes de pagamento (data mínima, dia da baixa), Pix Automático,
  DDA, conexões bancárias (dia do saldo, abertura da conta), conciliação (evento de desfazer), PDV no razão, recebíveis
  da venda, worker (hora mínima, "hoje" e rotina diária).
- **Caixa, estoque e Vendas (FUSO-EMPRESA, R-F6-31 e P-O16-01, 22/12/2026):** o relatório do caixa, as vendas por canal, os
  indicadores e o construtor contam a venda do PDV pelo dia da empresa; FEFO, vencimento, reserva por lote (expira à meia-noite
  da empresa), lista e aviso de lotes, ficha técnica e produção, peças, mão de obra e faturamento da OS usam o "hoje" dela; em
  Vendas, a emissão sem data informada, o espelho da venda do PDV, a validade do orçamento (tela, PDV e link) e o preço
  unitário sem data também. A leitura é `readCompanyTimeZone` na transação aberta, sem travar nada (no razão, antes das travas). Dia já
  gravado como `date` (emissão, espelho) e expiração de reserva já gravada não são recalculados. O vigia
  `backend/tests/fuso-empresa.test.ts` lista os usos de fuso fixo que ficaram, com o motivo; uso novo reprova.
- **Telas (FUSO-TELAS, 22/12/2026):** o "hoje" das telas é o da empresa ativa (`useBusinessDay`, `src/hooks/useBusinessDay.ts`), e o
  do estabelecimento nas telas fiscais que o têm em escopo. Fuso carregando ou com erro: a tela não sugere nem grava dia nenhum e
  a pessoa escolhe. A tela aberta desde ontem vira o dia na meia-noite da empresa e lê o relógio de novo ao salvar. Em Vendas, sem
  escolha da pessoa, a emissão não vai e o servidor decide. O vigia `src/lib/fuso-empresa-telas.test.ts` reprova dia fixo novo; a
  lista de exceções tem o motivo de cada uma.
- **O que faltava (FUSO-3, 22/12/2026):** no servidor passaram ao dia da empresa os contratos recorrentes (gerar, retomar e encerrar),
  o saldo da conciliação sem extrato, o filtro e a exportação da trilha, o ano do protocolo e o Pix Automático da LGPD e o fuso de
  fila nova do atendimento. A competência sugerida de nota recebida sem emissão e a nota na LGPD usam o **estabelecimento** (regra
  fiscal). Nas telas, todo instante é escrito por um formatador só, `formatInstant(instante, fuso)` (`src/lib/instante.ts`), com o
  fuso da empresa (`useCompanyZone`) ou, no documento fiscal, o do estabelecimento (`useEstablishmentZone`); fuso não lido escreve a
  hora de Brasília e diz isso. Campo de data e hora digitado também é a hora da empresa. Exceção do leiaute: a data do encerramento do
  MDF-e é a de Brasília.
- **Agenda (FUSO-3):** o compromisso é um instante (`timestamptz`) e nunca foi alterado. A tela, que escrevia Brasília, escreve a hora da
  empresa; fora de Brasília mostra também a hora antiga, "em Brasília", e um aviso. Corrigir compromisso marcado pela hora antiga é
  decisão da dona (evidencias/F06/FUSO-3/README.md, §2).
- **Nota da venda do caixa (REQ-F4-095, 01/01/2027):** a data do fato é o dia em que a venda foi feita (`sold_at` na venda sem internet,
  `created_at` na outra), no fuso do **estabelecimento do terminal** (sem ele, o da matriz). Um cálculo só, `pos/pos-sale-day.ts`, serve ao preço,
  à regra de imposto e à nota. A hora do aparelho nunca leva a venda para antes da abertura do turno, gravada pelo servidor,
  nem para depois da prova do servidor (a chegada da venda ou, se antes, o fechamento do turno); e a venda só fica antes de uma
  virada do imposto (todo 1º de janeiro e o início da cobrança de CBS e IBS, hoje 01/03/2027) com essa prova: sem ela, vale o dia da prova, e a venda sem
  internet fica a conferir em Caixa › Pendências, com o motivo `dia_da_virada`. Nota já autorizada não é refeita. O dia da venda em Vendas, no financeiro e nos relatórios
  continua o da empresa. Venda digitada, contrato e nota manual já trazem uma data, não um instante: vale a data gravada.
- **Fora do alcance (continua em `America/Sao_Paulo`; registrado em evidencias/F03/FUSO/README.md):** dia do extrato
  OFX e do Open Finance quando o arquivo/provedor manda instante com hora (`ofx.ts`, `open-finance/http.ts`); fontes de
  automação, painel, importações, saúde de integrações, dados de demonstração e referência fiscal (fora da trava); o
  `AccountingEvent.timezone` (fixo em `America/Sao_Paulo` pela restrição da 001770 — o `occurredOn` já é o dia da
  empresa; junção §5); `f3_provision_finance_defaults` (data de abertura da conta padrão — a empresa nasce no padrão,
  então o resultado é o mesmo).
- **Feriados:** continuam nacionais (D-03, PEND-14). **Estabelecimento/filial:** o fuso fica na empresa até existir
  a entidade (D-02, F4).
- O Brasil não tem horário de verão desde 2019; o banco de fusos IANA do Node e do Postgres cuida disso. Fusos
  brasileiros: `America/Noronha` (UTC−2), `America/Sao_Paulo` e demais UTC−3, `America/Manaus`/`Cuiaba`/
  `Campo_Grande`/`Porto_Velho`/`Boa_Vista` (UTC−4), `America/Rio_Branco`/`Eirunepe` (UTC−5).

## 3. Conformidade

| Exigência (Plano §18.9 / §4.1-13) | Situação | Prova |
|---|---|---|
| Datas de evento em UTC | **Conforme** (`timestamptz` em toda tabela nova) | migrações `2026120300*` |
| Data de negócio separada do instante | **Conforme** (`date` + `businessToday`) | §2.1 |
| Competência separada de vencimento e baixa | **Conforme** | `20261203000300_f3_titulos_e_razao.sql:94,160,220,288-289`; `tests/finance-ledger-postings.test.ts` |
| Fuso por estabelecimento | **Conforme por empresa** (D-01 resolvida pela F3-FUSO); por estabelecimento depende de D-02 | §2.3; `tests/f3-fuso-*.test.ts`, `tests/f3-fuso.integration.test.ts` |
| Calendário bancário | **Conforme** no nível nacional; parcial para praças locais (D-03) | `tests/banking-calendar.test.ts` |

## 4. Lacunas

| ID | Severidade | Lacuna | Prova | Encaminhamento |
|---|---|---|---|---|
| D-01 | MÉDIO | ~~Fuso fixo `America/Sao_Paulo`.~~ **Resolvida (F3-FUSO, 09/12/2026):** `public.companies.timezone` (IANA, padrão `America/Sao_Paulo`) e função única `businessToday(now, fuso)`; "hoje", atraso, cobrança, janela da régua e worker no relógio da empresa. Resta: extrato com hora e `AccountingEvent.timezone` (§2.3, "fora do alcance"). | `backend/shared/src/business-date.ts`; migração `20261203001799` | Fechada. Estabelecimento: D-02. |
| D-02 | MÉDIO | Não existe a entidade **estabelecimento/filial** (Plano §18.11). Hoje é tenant → empresa. O fuso, a praça bancária e o CNPJ da filial não têm onde morar. | `public.companies` (baseline `:1339-1347`); nenhuma tabela de estabelecimento | Decidir na F4 (ADR de estabelecimento, com CNPJ alfanumérico). Na F3, o `AccountingEvent` reserva `establishmentId` (nulo). **F4-A3 (10/12/2026):** entidade criada (`public.company_establishments`, fuso por estabelecimento) — ver ADR-0005; o restante do sistema passa ao fuso do estabelecimento na H5. |
| D-03 | BAIXO | Feriados estaduais e municipais fora do calendário. Boleto que vence em feriado da praça pode ser cobrado com multa pelo DZ23 quando o banco aceitaria sem encargo no dia seguinte. A lista oficial de feriados bancários (FEBRABAN) não foi conferida. | `banking-calendar.ts:9-10` | Validar a regra com a FEBRABAN e com o parceiro escolhido (PEND-14). Se for preciso, calendário por praça na F4/F5. |
| D-04 | MÉDIO (crítico para F8) | Não há fechamento ou trava de período na F3. O estorno usa a data da baixa original, então um mês "fechado" pode mudar (Ruling B3). Para a contabilidade (F8) o estorno precisa poder ser lançado no período aberto, com referência ao fato original. | ledger F3, Ruling B3 (`.superpowers/sdd/2026-12-03-F3-financeiro-bancos-cobranca/progress.md:59`) | O `AccountingEvent` separa `occurredOn` (data do fato) de `recordedAt` (instante do registro). A F8 decide o período contábil pelo fechamento. Trava de período do financeiro: PEND-15. |
| D-05 | INFORMATIVO | A competência do título é um dia (`competence_date date`); a DRE usa só o mês. É uma escolha consciente (permite filtrar por dia). Regra: a competência contábil é o mês de `competence_date`. | `20261203000300_f3_titulos_e_razao.sql:94`; `:289` | Documentado. |
| D-06 | INFORMATIVO | Instante informado pelo provedor (ex.: hora do pagamento) × instante de recebimento do aviso: a baixa usa o dia do pagamento informado pelo provedor; o aviso guarda `received_at`. Não há coluna separada de "data de conhecimento" para retificações. | `20261203000500_f3_conexoes_e_webhooks.sql:150` | O `AccountingEvent` guarda os dois (`occurredOn`, `recordedAt`) e a causa (`causationId` = id do aviso). |

## 5. Consequências

- Para relatórios e para a contabilidade, o dia que vale é a data de negócio (`date`), não o instante. O instante serve
  para trilha, ordenação e prazo.
- Qualquer código novo que precise de "hoje" usa `businessToday(now, fuso)` com o fuso da empresa
  (`businessTimeZoneOf`/`readCompanyTimeZone`, ou `ctx.timeZone`/`ctx.today` no worker). Proibido `new Date().toISOString().slice(0, 10)` em regra de negócio. Hoje esse padrão aparece em
  `financeFactDate` da LGPD, onde só é usado como reserva quando não há data válida
  (`backend/api/src/privacy/subject-requests/party-anonymizer.ts:144-148`); a F3-GUARDA troca por `businessToday()`.

## 6. Testes que provam esta ADR

`backend/tests/banking-calendar.test.ts`, `backend/tests/money-f3.test.ts`, `backend/tests/finance-charges.test.ts`,
`backend/tests/ofx-parser.test.ts`, `backend/tests/cash-flow-service.test.ts`, `backend/tests/dre-service.test.ts`,
`backend/tests/dunning-service.test.ts`, `backend/tests/finance-worker-runtime.test.ts`; F3-FUSO:
`backend/tests/f3-fuso-business-date.test.ts`, `f3-fuso-titulos.test.ts`, `f3-fuso-cobranca.test.ts`, `f3-fuso-regua.test.ts`,
`f3-fuso-worker.test.ts`, `f3-fuso-configuracao.test.ts`, `f3-fuso-migration.test.ts`, `f3-fuso.integration.test.ts`; FUSO-EMPRESA:
`backend/tests/fuso-empresa.test.ts`, `backend/tests/fuso-empresa.integration.test.ts`; FUSO-3: `backend/tests/fuso-3-servidor.integration.test.ts`,
`src/lib/instante.test.ts`, `src/pages/fuso-3-agenda.test.tsx`, `src/pages/fuso-3-telas.test.tsx`.
