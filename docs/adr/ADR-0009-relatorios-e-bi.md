# ADR-0009 — Relatórios e BI: fonte única, catálogo de métricas, semântica, motor, construtor, exportação e envio agendado

- **Status:** aceito (24/12/2026; proposto na F6-A2 em 21/12/2026). Aceito depois da auditoria da onda em que a C6 entrou e do CI verde do
  retrato dessa onda (plano da F6, tarefa A2, passo 3; REQ-F6-050). A implementação é das tarefas A1, A3, A5, B1–B3,
  C1–C6, D1, D2, E1, E2, H1–H3, I1, I2, F1–F3 e L1 da F6.
- **Base:** branch `dz23/f6-relatorios-bi`, HEAD `0d298c7a1` (criado em `7a00b7f42`, último HEAD da F5 na O22). Citações
  `arquivo:linha` conferidas nesse SHA. As linhas citadas pelo plano no levantamento "O que existe hoje" (feito em
  `7a00b7f42`) foram reconferidas aqui e não mudaram.
- **Normas de referência:** GOAL V3.2 §12 (F6: entregar e aceite), §0, §5 princípios 6, 7, 9, 10, 11 e 12, §9
  (invariantes "saldo, fluxo de caixa, faturamento, receita, contas a receber, lucro e margem não são sinônimos" e "DRE
  gerencial não é demonstração contábil"); Plano Mestre V3.1 §3 (linha "Relatórios e BI"), §5 (linha F6), §12, §18.9,
  §18.10, §18.15, §18.16; DEC-63 (menu enxuto por ramo), DEC-68 (experiência da Conta Azul, acima dela); plano da F6
  (`planos/2026-12-21-F6-relatorios-bi.md`), decisões 1–15 e "Foco de revisão"; ADR-0001 (dinheiro), ADR-0002 (datas),
  ADR-0003 (`AccountingEvent`), ADR-0007 (estoque e custo).
- **Requisitos:** REQ-F6-050 (esta ADR), REQ-F6-024 (catálogo de métricas), REQ-F6-025 (semântica).
- **Esta ADR não tem código.** Ela registra as decisões do plano da F6 com contexto, alternativa e consequência, e os
  exemplos numéricos fechados à mão que as tarefas transformam em teste. Nada aqui decide além do plano; o que o plano
  deixou em aberto está em §6 ("Lacunas e achados"), encaminhado ao coordenador; as decisões dele (R-F6-02 a R-F6-06,
  LEDGER) estão citadas no fim da §6.

## 1. Contexto

O DZ23 já calcula vários relatórios no servidor, cada um no seu módulo, e alguns indicadores ainda no navegador:

- **DRE gerencial** (F3-B7): competência e caixa, modelos editáveis, centro de custo, `partial` para perfil restrito, até
  24 meses (`backend/api/src/plugins/finance-dre.ts:246`, `backend/api/src/finance/dre/*`).
- **Fluxo de caixa** (F3-B6): diário e mensal, previsto × realizado, conferência com o razão
  (`backend/api/src/plugins/finance-cash-flow.ts:179-201`, `backend/api/src/finance/cash-flow/*`).
- **Vendas** em dois lugares: Vendas da F2-C8 (por dia, mês, vendedor, cliente e item, com conferência com contas a
  receber; "nenhuma escrita nem auditoria", `backend/api/src/plugins/sales-reports.ts:57`; regra das vendas confirmadas
  pela data de emissão em `sales-reports.ts:307-311`) e Caixa da F5-R1 (`backend/api/src/plugins/pos-reports.ts:262-268`).
  A venda do PDV é **espelhada** em Vendas com origem `pdv` (`backend/api/src/pos/pos-sales-sync.ts:6`, `:60`).
- **Estoque** (F5-B7): ABC, giro e reposição (`backend/api/src/plugins/inventory-analytics.ts:146-157`); custo só para quem
  vê custo (R-F5-08, R-F5-20).
- **Indicadores:** a página Relatórios soma no navegador (`src/pages/ReportsPage.tsx`); o Início tem métricas do servidor
  com comparação ao período anterior (`backend/api/src/dashboard/dashboard.types.ts:109-110`, `previousValue` e
  `changePercent`); a Saúde do cliente é calculada no navegador, com "suporte aproximado" sem selo
  (`src/stores/healthScoreStore.ts:116-223`).
- **Faltam:** compras, CMV e contratos na biblioteca; construtor; visões salvas; XLSX e PDF no servidor; exportação
  auditada; envio agendado; comparação de períodos fora do Início; um lugar único que diga origem, fórmula, período,
  atualização e limitações de cada número.
- **Peças reaproveitáveis:** arredondamento NBR 5891 em `divideRoundHalfEven` (`backend/shared/src/rounding.ts:28`);
  rateio pelo maior resto em `allocateProportionally` (`backend/shared/src/money.ts:170`); visibilidade de títulos por
  centro de custo e conta em `titleVisibilityFor` (`backend/api/src/finance/ledger/title-visibility.ts:53`); dia de
  negócio no fuso da empresa em `businessDateOf`/`zonedInstant` (`backend/shared/src/business-date.ts:85`, `:106`) e
  `readCompanyTimeZone` (`backend/api/src/companies/business-time-zone.ts:38`); trilha na mesma transação em
  `recordAuditInForeignTransaction` (`backend/api/src/audit-trail/audit-writer.ts:72`); chave de objeto por inquilino em
  `ObjectKeyBuilder` (`backend/api/src/storage/objects/object-key-builder.ts:16`); porta de mensagens da F3
  (`MessageChannel`, `MessageChannelError` e tipos de falha em `backend/api/src/dunning/channels/channel.port.ts:42`,
  `:53`, `:51`; simulador em `:115`); recurso de acesso `reports` já existente, com 5 ações (dono e administrador tudo;
  financeiro, contador e somente leitura `view`; concessões de `view` em `backend/api/src/access-control/presets.ts:104`,
  `:177`).

Sem regra única, cada relatório novo inventaria a sua base de período, o seu jeito de arredondar percentual, o seu
escopo de acesso e o seu formato de arquivo — exatamente os riscos 1 a 5 do "Foco de revisão" do plano (número que não
bate com a fonte, indicador semanticamente errado, vazamento por permissão, exportação que expõe ou se perde, envio
que dispara sem autorização). Esta ADR fixa as regras antes das tabelas (B1) e do motor (B2).

## 2. Decisões

Cada item traz **decisão**, **motivo**, **alternativa rejeitada**, **custo se estiver errado** e **como testar**. Os
números entre crases são centavos (`*Cents`), milésimos (`*QtyMilli`) ou pontos-base (`*Bp`), conforme a unidade.

### 2.1 Fonte única, adaptadores e "relatório só lê" (decisão 1)

- **Decisão.** O domínio novo `backend/api/src/reports/` **consolida** o que existe em vez de recalcular. Entram na
  biblioteca por **adaptador que chama o serviço existente**, com o mesmo `backend` e a mesma visibilidade:
  - DRE gerencial → `DreService` (`finance/dre/*`), rota antiga `GET /api/finance/dre` (C4);
  - fluxo de caixa → `CashFlowService` (`finance/cash-flow/*`), rota antiga `GET /api/finance/cash-flow` (C4);
  - vendas da F2 → `SalesReportService` (`sales-reports/*`) (C5);
  - vendas do caixa da F5-R1 → `PosSalesReportService` (`pos/reports/*`) (C5);
  - ABC, giro e reposição do estoque da F5-B7 → `InventoryAnalyticsService` (`inventory/analytics/*`) (C5, C6).

  Compras (C1), CMV (C2), contratos (C3) e indicadores (C6) ganham **leitores novos** (`*.reader.ts`) sobre as tabelas
  transacionais (`purchase_*`, `inventory_stock_movements`, `sales_contract*`, `fin_*`). **Ninguém altera** os serviços
  e plugins antigos; as rotas antigas **continuam** (nenhuma funcionalidade removida); DRE e fluxo continuam também em
  Financeiro e o relatório do caixa no Caixa — a biblioteca abre a mesma tela.
  - **Regra de equivalência:** cada adaptador tem teste "a biblioteca devolve exatamente o mesmo total da rota antiga
    para a mesma consulta e o mesmo perfil".
  - **Relatório só lê:** nada em `reports/library/**`, `reports/builder/**` e `reports/indicators/**` grava em tabela
    de domínio (nenhum `INSERT/UPDATE/DELETE`, nenhuma chamada a serviço de escrita de vendas, financeiro, estoque,
    compras ou fiscal). As únicas escritas da F6 são nas tabelas próprias `report_*` e na trilha.
  - **Trilha:** toda escrita da F6 grava `audit_trail` na **mesma transação** (`recordAuditInForeignTransaction`) com
    os prefixos `reports.definition.*`, `reports.view.*`, `reports.export.*`, `reports.schedule.*`,
    `reports.delivery.*` e `reports.reconciliation.*`. Ler relatório na tela **não** grava trilha (como hoje);
    exportar e baixar **gravam** (§2.8).
  - **Idempotência (Plano §18.10):** todo `POST` que cria definição, visão, exportação ou agendamento aceita
    `idempotencyKey` (16–128): mesma chave e mesmo corpo → mesmo resultado (`replayed: true`); outro corpo →
    `409 REPORT_IDEMPOTENCY_CONFLICT`.
- **Motivo.** Fonte única (GOAL §5 princípio 7): um número que existe em dois lugares tem de ser o mesmo nos dois.
  Reaproveitar também é o que impede "nenhuma funcionalidade removida" de virar promessa.
- **Alternativa rejeitada.** Recalcular DRE, fluxo, vendas e indicadores de estoque com leitores próprios da F6
  (caminho paralelo): dois números para a mesma pergunta e duas regras para manter.
- **Custo se estiver errado.** As limitações dos serviços antigos são herdadas (ex.: vendas da F2 e financeiro sem
  unidade de negócio, `20261202000700` e `20261203000300`). Mitigação: cada limitação é escrita na métrica do catálogo
  (§2.2) e aparece na tela.
- **Como testar.** C4 `DRE da biblioteca = /api/finance/dre` e equivalência com `/api/finance/cash-flow` (diário e
  mensal); C5 `igual ao relatório de vendas da F2` (`netCents 62000`), `canal PDV igual ao relatório do caixa`
  (`12000`), `ABC igual ao /api/inventory/v2/analytics/abc`; A3 `f6-relatorios-so-leem.test.ts` (varre as três pastas
  e falha com `INSERT INTO`, `UPDATE `, `DELETE FROM`, `.insert(`, `.update(`, `.delete(` ou import de `ledger.service`,
  `sales.service`, `stock-ledger.service`, `issuance`; lista de exceções explícita e vazia); suítes da F2, F3 e F5
  (`sales-report*`, `dre*`, `cash-flow*`, `pos-sales-report*`, `inventory-analytics*`) continuam PASS sem mudança.

### 2.2 Catálogo de métricas

- **Decisão.** Toda métrica de todo relatório e indicador mora em `backend/api/src/reports/catalog/metrics/<dominio>.metrics.ts`
  e entra em `METRIC_CATALOG` (`reports/catalog/index.ts`, arquivo de junção a partir da A3). Campos obrigatórios
  (`MetricDefinition`, `backend/shared/src/report-metric.types.ts`, A3):

  | Campo | Conteúdo |
  |---|---|
  | `key` | chave única, `^[a-z][a-z0-9_]{2,60}$` |
  | `label` | rótulo para gente, único no catálogo |
  | `unit` | `centavos \| milesimos \| contagem \| pontos_base \| dias` |
  | `basis` | base de período, **uma só**: `emissao \| competencia \| caixa \| posicao \| movimento` |
  | `origin` | tabelas e colunas de onde o número sai (`origin.tables` não vazio) |
  | `formula` | fórmula em texto para gente (não vazia) |
  | `refresh` | atualização: `tempo_real_na_consulta \| retrato_do_envio` |
  | `limitations` | o que o número não cobre (não vazio; "Nenhuma conhecida." só se escrita) |
  | `revealedBy` | recursos de acesso (`{ resource, action: 'view' }`) que revelam a métrica |
  | `estimate` | `true` só para estimativa (selo **Estimativa** na tela) |
  | `domain` | domínio do catálogo (compras, cmv, contratos, financeiro, vendas, estoque, indicadores, operacional, inicio) |

  Regras (`validateCatalog`, `reports/catalog/validate-catalog.ts`, A3 — devolve a lista de erros, vazia = válido):
  1. chave única e no formato acima; rótulo único;
  2. `formula`, `origin.tables` e `limitations` não vazios;
  3. `estimate: true` exige limitação que contenha "estimativa";
  4. rótulo com "Receita" só com `basis: 'competencia'`;
  5. rótulo com "DRE" **nunca** contém "contábil";
  6. rótulo "Faturamento" só com `emissao`; "Recebido" só com `caixa`; "Saldo" só com `posicao`.

  O servidor devolve as chaves das métricas usadas em cada resposta (`ReportResult.metrics`, §2.5) e expõe o catálogo em
  `GET /api/reports/metrics` e `GET /api/reports/metrics/:key` (B2; exige `reports.view` **ou** o acesso de alguma fonte
  que revela a métrica). A tela mostra "Sobre esta métrica" em todo número (F1). Métrica desconhecida →
  `REPORT_METRIC_NOT_FOUND`.
- **Motivo.** GOAL §12 pede que cada número diga de onde vem, como é calculado, de que período é, quando foi
  atualizado e o que não cobre; e o GOAL §9 proíbe tratar faturamento, receita, recebido, saldo, lucro e margem como
  sinônimos. Uma lista única validada por teste é a forma de provar as duas coisas.
- **Alternativa rejeitada.** Descrições soltas nos esquemas OpenAPI e em comentários (como hoje, ex.:
  `sales-reports.ts:307`): não são verificáveis, divergem da tela e não impedem rótulo errado.
- **Custo se estiver errado.** Uma regra de rótulo rígida demais pode recusar um rótulo legítimo (ver §6, A-01 e A-02).
  Mitigação: a correção é no rótulo ou numa exceção nomeada do `validateCatalog`, nunca no cálculo.
- **Como testar.** A3 `report-metric-catalog.test.ts` (catálogo de exemplo com rótulo "Receita" de base `caixa`, dois
  rótulos iguais, estimativa sem limitação e "DRE contábil" → os 4 erros na mensagem; `metricByKey('nao_existe')` →
  `REPORT_METRIC_NOT_FOUND`); C6 `report-catalog-semantica.test.ts` (o catálogo inteiro passa; as métricas da §2.3 são
  chaves e rótulos distintos com origens e bases distintas; nenhum rótulo de indicador usa "lucro" sem ser o resultado da
  DRE); I2 `report-catalog-inicio.test.ts`; cada tarefa C*/I* roda `validateCatalog` sem erro com as suas métricas.

### 2.3 Tabela semântica (GOAL §9) e definições dos indicadores (decisão 9)

- **Decisão.** As métricas abaixo são **diferentes**, com chaves, rótulos, origens e bases diferentes. Os exemplos são
  os valores fechados à mão dos testes do plano (cenários `SINTETICO`, empresa A). Percentual sempre em pontos-base por
  `ratioBp` (§2.4); dias por `weightedAverageDays`; todo arredondamento por `divideRoundHalfEven` (NBR 5891).

  | Métrica | Chave (tarefa) | Origem | Fórmula | Base | Exemplo fechado à mão |
  |---|---|---|---|---|---|
  | **Faturamento** | `faturamento` (C5) | `sales_documents` (vendas confirmadas de Vendas) + vendas do PDV, a venda do PDV espelhada em Vendas (origem `pdv`) contada **uma vez**, no canal `pdv` | Σ vendas confirmadas não canceladas, líquido de desconto, com frete e outros custos: é o total da venda, o mesmo do relatório de vendas (R-F6-78; o texto antigo dizia "sem frete" e divergia do catálogo e da conferência diária) | `emissao` | V1 (Vendas) `50000` + PDV `12000` espelhada = `62000` (**não** `74000`); V2 `20000` cancelada fora; nov `40000` → dez × nov `deltaCents 22000`, `percentBp 5500` |
  | **Faturamento após descontos** | `vendas_itens_faturamento` (construtor, R-F6-84 e) | itens das vendas confirmadas de Vendas (sem o espelho do PDV) + itens das vendas concluídas do caixa | Σ dos itens vendidos, já com o desconto, **sem frete e outros custos** (o frete é da venda inteira e não é dividido por item) | `emissao` | itens `50000` + frete e outros custos `2000`: por item `50000`, `faturamento` da venda `52000` |
  | **Devoluções de vendas** | `devolucoes_vendas` (FIX-REV-A) | deduções que as notas de devolução de venda lançaram no razão financeiro | Σ (abatimento do título aberto + crédito ao cliente), com o sinal trocado, no dia do lançamento da devolução; no canal da venda original | `emissao` | Vendas `30000` + PDV `10000` = `40000` |
  | **Faturamento líquido de devoluções** | `faturamento_liquido_devolucoes` (FIX-REV-A) | `faturamento` e `devolucoes_vendas` | faturamento − devoluções de vendas do período; pode ficar negativo quando a devolução é de venda de outro período | `emissao` | `75000` − `40000` = `35000`; só devolução no período → negativo |
  | **Receita** | `dre_receita_bruta` (C4) | `fin_ledger_entries`, `fin_installments`, `fin_allocations`, `fin_dre_layouts` (via `DreService`) | receita bruta da DRE gerencial por competência | `competencia` | dez `100000` × nov `80000` → `deltaCents 20000`, `percentBp 2500`; perfil só com CC1 → `partial: true`, dez `60000` |
  | **Recebido** | métrica de recebido do resumo operacional (I1, `operacional.metrics.ts`); `revenue_received` do Início (I2) | razão financeiro (mesma regra do Início, `/api/dashboard/summary`) | Σ baixas a receber no período | `caixa` | recebido `30000` (igual ao Início para o mesmo período) |
  | **Contas a receber** | a receber em aberto (I1); `receivables_open` (I2) | razão financeiro / parcelas a receber | Σ em aberto na data; "vencido" = em aberto com vencimento passado no dia da empresa | `posicao` | em aberto `70000`, vencido `15000` (iguais ao Início) |
  | **Contas a pagar** | sem métrica de total própria na F6 (ver §6, A-06); aparece no conjunto `titulos_financeiros` (B3), no previsto de saídas do fluxo (`fluxo_previsto_saidas`, C4) e na base do PMP (C6) | `fin_installments` (direção pagar), com `titleVisibilityFor` | Σ em aberto na data | `posicao` | sem valor fechado no plano |
  | **Saldo** | `saldo_contas` (C4) | razão das contas bancárias (via `CashFlowService`) | saldo das contas numa data | `posicao` | sem valor fechado no plano; provado pela equivalência da C4 |
  | **Lucro / resultado** | `dre_resultado`, rótulo "Resultado da DRE gerencial" (C4) | as mesmas da DRE | resultado do modelo de DRE da empresa | a da DRE (ver §6, A-03) | sem valor fechado no plano; provado pela equivalência da C4 |
  | **Margem bruta gerencial** | `margem_bruta_gerencial_bp` (C6) | faturamento líquido de devoluções e CMV (C2) | `ratioBp(faturamento líquido de devoluções − cmv, faturamento líquido de devoluções)` (R-F6-65); faturamento pela data da venda, devolução pela data do lançamento e custo no dia da venda (o da mercadoria devolvida, no dia em que o financeiro lançou a devolução); só a parte da venda com custo lançado; rotulada "gerencial" (não contábil) | ver §6, A-04 | líquido `62000` (sem devolução), CMV `3300` → 58700 ÷ 62000 = 94,677 % → `9468` bp; líquido `35000`, CMV `30000` → 5000 ÷ 35000 = 14,286 % → `1429` bp; sem líquido positivo → `null` ("sem base") |
  | **CMV** | `cmv` (C2) | `inventory_stock_movements` (saídas por venda, PDV e OS e os estornos delas); conferência com `accounting_events` (domínio `inventory`) | Σ valor das saídas por venda, PDV e OS − Σ valor dos estornos dessas saídas, no período, pelo custo médio do razão (ADR-0007 §2.3) | `movimento` | cenário da ADR-0007 (P): saídas `5500` (Vendas) + `1100` (PDV) + `2200` (OS) − estorno `5500` = `3300`; por origem: venda `0`, pdv `1100`, ordem_servico `2200`; ajuste de inventário e transferência não entram |
  | **Ticket médio** | `ticket_medio` (C5) | faturamento líquido de devoluções e quantidade de vendas | faturamento líquido de devoluções ÷ quantidade de vendas **não canceladas** (R-F6-65); a venda devolvida continua contando na quantidade | `emissao` | sem devolução: `62000` ÷ 2 = `31000`; com devolução: `35000` ÷ 2 = `17500` |
  | **Inadimplência** | `inadimplencia_bp` (C6) | parcelas a receber | `ratioBp(em aberto vencido, total com vencimento no período)` | ver §6, A-05 | `15000` ÷ `100000` → `1500` bp |
  | **PMR** | `pmr_dias` (C6) | baixas a receber do período **com dinheiro de fato** (devolução, retenção e outras baixas sem dinheiro ficam fora: R-F6-84 b) | média dos dias entre emissão e baixa, ponderada pelo valor baixado (`weightedAverageDays`) | ver §6, A-05 | `30000` em 10 dias e `70000` em 40 dias → 3.100.000 ÷ 100.000 = `31` |
  | **PMP** | `pmp_dias` (C6) | baixas a pagar do período **com dinheiro de fato** (R-F6-84 b) | idem, a pagar | ver §6, A-05 | `20000` em 15 dias e `20000` em 45 dias → 1.200.000 ÷ 40.000 = `30` |
  | **Giro** | `giro_estoque` (C6, pelo adaptador da B7) | `InventoryAnalyticsService` (`/api/inventory/v2/analytics/turnover`) | a da F5-B7, sem recálculo | ver §6, A-05 | sem valor fechado no plano; equivalência com a rota da B7 |
  | **Cobertura** | `cobertura_dias` (C6, pelo adaptador da B7) | idem | a da F5-B7, sem recálculo | ver §6, A-05 | idem |
  | **Receita recorrente mensal contratada** | `contratos_receita_recorrente_mensal` (C3; repetida no indicador da C6) | `sales_contracts`, `sales_contract_items`, `sales_contract_adjustments` | Σ valor vigente ÷ meses da periodicidade, arredondado **por contrato** (NBR 5891) | `posicao` no último dia (ver §6, A-01) | A mensal `33000` (reajuste de 10 % vigente em 01/12/2026) + B trimestral `30000` (90000 ÷ 3) + D anual `8333` (100000 ÷ 12 = 8333,33) = dez `71333`; nov `68333` (C, mensal `20000`, cancelado em 30/11, não está ativo no último dia) → `deltaCents 3000`, `percentBp 439` |

  Métricas de apoio com o mesmo rigor: compras (C1: `compras_pedidos_emitidos`, `compras_valor_pedido` em `emissao`;
  `compras_recebido`, `compras_devolvido`, `compras_recebido_liquido` em `movimento`; `compras_em_aberto` em `posicao`;
  exemplo: pedido `100000`, recebido `50000`, devolvido `10000`, recebido líquido `40000`, em aberto `50000`; por produto
  P1 `40000`, P2 `0`); contratos (C3: `contratos_ativos` `posicao`; `contratos_cancelados` e
  `contratos_receita_recorrente_perdida` em `competencia` — nov: `1` cancelamento, perdida `20000`; `contratos_faturado`
  `competencia` — dez `33000`); estoque (C5: `estoque_quantidade`, `estoque_valor` em `posicao`, `estoque_custo_medio_exibido`
  só exibição — em 21/12: P `17,000` un, `18700`, custo médio exibido `"11.0000"`); DRE e fluxo (C4:
  `dre_caixa_entradas`, `dre_caixa_saidas`, `fluxo_entradas_realizadas`, `fluxo_saidas_realizadas`,
  `fluxo_previsto_entradas`, `fluxo_previsto_saidas`); resumo operacional (I1: conversão do CRM = ganhas ÷ (ganhas +
  perdidas) do período — 2 ganhas, 1 perdida, 2 abertas → `6667` bp, **não** `4000`).
- **Motivo.** O GOAL §9 é uma invariante: confundir recebido com receita, ou margem sobre recebido, é número errado
  com cara de certo. As definições dos indicadores (decisão 9) são fixadas por escrito para serem trocáveis num lugar só.
- **Alternativa rejeitada.** Um "valor" genérico por relatório, ou indicadores com nome de mercado sem fórmula
  escrita (ex.: conversão do CRM dividindo ganhas por **todas**, como a `ReportsPage.tsx` faz hoje).
- **Custo se estiver errado.** O contador pode preferir outra definição de margem, inadimplência, PMR/PMP ou
  mensalização → PEND-93. A troca fica localizada na fórmula do catálogo e no leitor do indicador. O contador também precisa validar o
  ticket médio pelo líquido com a venda devolvida ainda contando no divisor (R-F6-65).
- **Como testar.** C5 `faturamento consolidado` (`62000`), `por canal`, `comparação dez × nov`; C2 `CMV do período`
  (`3300`), `por origem`, `estorno abate o CMV`; C3 `receita recorrente mensal em dez/2026` (`71333`), `em nov/2026`
  (`68333`), `anual mensalizado = 8333 com a limitação escrita`; C6 `ticket médio` (`31000`), `margem bruta gerencial`
  (`9468`), `inadimplência` (`1500`), `PMR` (`31`), `PMP` (`30`), `sem vendas a margem é sem base`; C4 receita bruta dez
  × nov; I1 `conversaoBp 6667`; C6 `report-catalog-semantica.test.ts`; FIX-REV-A `f6-vendas-devolucoes.integration.test.ts` (devoluções,
  líquido, ticket `17500` e margem `1429`).

### 2.4 Períodos e comparação (decisões 7 e 8)

- **Decisão.**
  - **Período** é sempre `from`/`to` em **data de negócio** (`AAAA-MM-DD`) no **fuso da empresa** (ADR-0002 §2.3;
    `public.companies.timezone`, padrão `America/Sao_Paulo`); "hoje" vem do relógio injetado, nunca de `new Date()`
    solto em serviço testado por data. Aritmética de data civil em UTC, sem `Date` local (ADR-0002 §2.1, regra 2).
  - **Presets** (`resolvePeriod`, `backend/shared/src/report-period.ts`, A3): `hoje`, `ontem`, `ultimos_7_dias`,
    `ultimos_30_dias`, `mes_atual`, `mes_anterior`, `trimestre_atual`, `ano_atual`, `ano_anterior`, `personalizado`
    (`from > to` → `REPORT_PERIOD_INVALID`, 422).
  - **Buckets** (`bucketsOf`): `dia` (`AAAA-MM-DD`), `semana` (a segunda-feira da semana ISO), `mes` (`AAAA-MM`).
  - **Limites** (`assertPeriodLimit` → `REPORT_PERIOD_TOO_LONG`, 422): 366 dias nos relatórios por dia; 24 meses por mês
    (DRE).
  - **Comparação** (`ComparisonMode`): `nenhuma`, `periodo_anterior`, `ano_anterior`. Período anterior = mesma duração,
    imediatamente antes; quando o período é de **meses cheios**, os mesmos meses cheios imediatamente antes. Ano
    anterior = mesmo período um ano antes, com 29/02 → 28/02.
  - **Variação e percentual** (`backend/shared/src/report-compare.ts`, A3): `compareCents(current, previous)` →
    `{ currentCents, previousCents, deltaCents = current − previous, percentBp }`; `ratioBp(n, d)` =
    `divideRoundHalfEven(n × 10000, |d|)` com o sinal de `n`; **base 0 → `null` ("sem base")**, nunca 0 % nem infinito;
    base negativa: a variação é calculada sobre o valor absoluto da base. `weightedAverageDays` = Σ(v × d) ÷ Σv por NBR
    5891; lista vazia → `null`.
- **Motivo.** Aritmética determinística (GOAL §5 princípio 11) e datas sem ambiguidade de fuso (ADR-0002). "Infinito"
  e "0 %" com base zero são números inventados.
- **Alternativa rejeitada.** Percentual em ponto flutuante (`Number(x.toFixed(2))`, proibido pela ADR-0001 §2.5) e
  período anterior sempre de mesma duração em dias (compara "out–dez" com 92 dias soltos em vez de "jul–set").
- **Custo se estiver errado.** Nenhum relevante (decisões 7 e 8 do plano).
- **Como testar.** A3 `report-period.test.ts`: `resolvePeriod({preset:'mes_atual'}, '2026-12-21')` →
  `2026-12-01..2026-12-21`; `mes_anterior` → `2026-11-01..2026-11-30`; `ultimos_30_dias` → `2026-11-22..2026-12-21`;
  `trimestre_atual` → `2026-10-01..2026-12-21`; `ano_atual` → `2026-01-01..2026-12-21`;
  `previousPeriod(2026-12-01..2026-12-21)` → `2026-11-10..2026-11-30` (21 dias); `previousPeriod(2026-10-01..2026-12-31)`
  → `2026-07-01..2026-09-30` (meses cheios); `samePeriodLastYear(2028-02-01..2028-02-29)` → `2027-02-01..2027-02-28`;
  `bucketsOf(2026-01-30..2026-03-02, 'mes')` → `['2026-01','2026-02','2026-03']`; `bucketsOf(2026-12-16..2026-12-28,
  'semana')` → `['2026-12-14','2026-12-21','2026-12-28']`; `2025-01-01..2026-01-02` por dia → `REPORT_PERIOD_TOO_LONG`
  (367 dias) e `2026-01-01..2026-12-31` passa (365); `businessDateIn(2026-12-22T02:30:00Z, 'America/Sao_Paulo')` →
  `2026-12-21` e com `UTC` → `2026-12-22`. `report-compare.test.ts`: `compareCents(12000,10000)` → `{2000, 2000}`;
  `(10000,0)` → `percentBp null`; `(0,0)` → `{0, null}`; `(1,3)` → `{-2, -6667}`; `(-500,1000)` → `{-1500, -15000}`;
  `(-500,-1000)` → `{500, 5000}`; `ratioBp(1,20000)` → `0` (0,5 → par 0); `ratioBp(3,20000)` → `2` (1,5 → 2);
  `ratioBp(58700,62000)` → `9468`; `ratioBp(5,0)` → `null`; `weightedAverageDays([{30000,10},{70000,40}])` → `31`.
  `report-compare.property.test.ts` (500 casos, semente fixa): `deltaCents === current − previous`; `percentBp === null
  ⇔ previous === 0`; sinal de `percentBp` = sinal de `deltaCents`. C4 período de 25 meses → `REPORT_PERIOD_TOO_LONG`.

### 2.5 Envelope `ReportResult` e bloco de conferência

- **Decisão.** Todo relatório (biblioteca, construtor, exportação, envio e conferência) devolve o mesmo envelope
  (`backend/api/src/reports/types.ts`, A3):
  `reportKey`, `title`, `period`, `comparison { mode, period }`, `columns` (`ReportColumn` com `ColumnKind` =
  `texto | centavos | milesimos | inteiro | pontos_base | data | dias`, igual ao `ExportColumnKind` da A5), `rows`,
  `page` (ou `null`), `totals`, `totalsComparison` (por `compareCents`), **`reconciliation: ReconciliationLine[]`**
  (`label`, `reportCents`, `sourceCents`, `differenceCents`, `source`), `metrics` (chaves do catálogo), `partial`,
  `restricted`, `limitations`, `generatedAt`, `dataAsOf` (instante do retrato), `timeZone`.
  - **Bloco de conferência** (o que cada relatório confere com o quê):

    | Relatório | Total do relatório | Fonte da conferência |
    |---|---|---|
    | compras (C1) | recebido − devolvido | Σ `value_cents` do razão de estoque nos tipos `purchase_receipt` e `purchase_return` do período (origem compra) — exemplo `40000` × `40000`, diferença `0` |
    | CMV (C2) | `cmv` | Σ `amountCents` dos `AccountingEvent` do estoque de saída por venda menos estornos no período (ADR-0007 §2.13) — diferença `0` |
    | contratos (C3) | `contratos_faturado` | Σ `fin_documents` de origem contrato na competência — diferença `0` |
    | DRE (C4) | DRE por competência | Σ razão de competência por grupo |
    | fluxo (C4) | realizado | Σ linhas de caixa (a conferência que o `CashFlowService` já faz, exposta no envelope) |
    | vendas (C5) | faturamento; canal PDV | relatório de vendas da F2 (`netCents`); relatório do caixa da F5-R1 (`totals`) |
    | estoque (C5) | valor da posição | Σ `inventory_item_stock.stock_value_cents` = Σ razão (ADR-0007 §2.12) |

  - **Diferença ≠ 0 é alerta, nunca escondida**: aparece no envelope, na tela, na exportação e no PDF ("Conferência:
    diferença R$ 0,00" quando bate).
  - **Rotina `conferencia-relatorios`** (H1, diária às 05:00 do dia de negócio de cada empresa, mês fechado anterior e
    mês corrente até ontem): executa cada relatório como sistema (acesso total da empresa, só leitura) e recalcula os
    totais direto da fonte bruta (`raw-totals.reader.ts`, SQL independente do leitor do relatório). Divergência → trilha
    `reports.reconciliation.divergent`, sino ao dono e saúde degradada (`FinanceJobDegradedError`, sem laço apertado);
    sem divergência → `reports.reconciliation.ok` uma vez por dia. Relatório que não pôde ser conferido (tempo, volume ou erro) →
    `reports.reconciliation.incomplete` com os nomes, aviso ao dono e saúde degradada; a ordem da biblioteca roda um lugar por dia,
    para nenhum ficar sempre de fora (FIX-F6-W6). **Nunca corrige nada.**
- **Motivo.** Aceite do GOAL §12: "cada total reconcilia com a fonte transacional". Um envelope único deixa a tela, a
  exportação e o envio iguais e impede relatório sem conferência.
- **Alternativa rejeitada.** Formato próprio por relatório e conferência só em alguns (como hoje: vendas × recebíveis
  na F2, fluxo × razão na F3, estoque na F5-B2).
- **Custo se estiver errado.** Um relatório cuja fonte não tem total independente fica sem conferência significativa.
  Mitigação: a H1 recalcula de SQL independente e a revisão da J3 confere o catálogo.
- **Como testar.** C1 `conferência com o razão`; C2 `conferência com o AccountingEvent`; C3 `conferência com os títulos
  de origem contrato`; C4 conferência do fluxo com diferença `0`; C5 `conferência valor = Σ razão`; B2
  `report-runner.test.ts` (`metrics` só com chaves do catálogo; `dataAsOf` = instante do retrato); H1
  `reports-reconciliation-job.test.ts` (0 divergência no seed; divergência plantada de `1100` → `1200` acusa `cmv` com
  `differenceCents 100`, ou título de contrato apagado logicamente acusa `contratos` com `33000`; segunda rodada não
  duplica a trilha `ok`; empresa B não é lida com o contexto da A).

### 2.6 Escopo de acesso e "relatório roda com o acesso de quem vê" (decisões 3, 11 e 14)

- **Decisão.**
  - **Ordem no servidor:** `requireAuthentication` → empresa ativa da sessão (`companyId` de outra →
    `403 WORKSPACE_RECORD_COMPANY_DENIED`) → RBAC `workspace:data:read|write` → perfil (`requireAccess` /
    `requireAnyAccess`) **no `preValidation`, antes de ler consulta ou corpo e antes de qualquer leitura que revele
    existência** → zod → leitura. Quem não pode recebe **403 primeiro**, nunca 400/404/422 de domínio. Decisão de cada
    rota num fragmento `backend/api/src/access-control/route-inventory/f6-<area>.ts`.
  - **Não revelar existência:** `:key` de relatório desconhecida ou que a pessoa não pode abrir → o mesmo
    `404 REPORT_NOT_FOUND`; id de outra empresa ou de registro alheio → `404` igual ao inexistente.
  - **Escopo único** `ReportScope` (B2): `tenantId`, `companyId`, `actorId`, `isOwner`, `timeZone`, `today`,
    `businessUnitIds`, `titleVisibility { receber, pagar }` (por `titleVisibilityFor`, `title-visibility.ts:53`) e
    `access`.
  - **Unidade de negócio:** só o dono vê todas (`'all'`); para os demais a lista vai **sempre como lista**, vazia = "só
    registros sem unidade", **nunca** "sem filtro" (proibido `units.length > 0 ? units : null`). Fonte sem unidade (vendas
    da F2, financeiro, contratos) é da empresa inteira e a métrica declara isso em `limitations`.
  - **Centro de custo e conta:** relatórios financeiros usam `titleVisibilityFor` e devolvem `partial: true` quando o
    perfil é restrito; filtrar por centro fora do escopo → `403 ACCESS_SCOPE_DENIED`.
  - **Acesso de cada relatório = o da fonte** (o mesmo da rota original): DRE `reports.view` + `finance_receivables.view`
    + `finance_payables.view` ("só os seus" → `403 ACCESS_OWN_ONLY`); fluxo `bank_accounts.view` e
    (`finance_receivables.view` ou `finance_payables.view`); vendas `sales.view` com "só os seus" (canal PDV exige também
    `pos.view`, senão sai `restricted`); caixa `pos.view`; estoque `inventory.view`, custo e valor só para quem vê custo
    (R-F5-08, R-F5-20); CMV `inventory.view` **e** ver custo (sem custo → 403; o CMV é só valor); compras
    `purchases.view`; contratos `contracts.view` + `finance_receivables.view` para o faturado (sem ele → `faturado null`
    e `restricted: ['finance_receivables']`); indicadores = interseção das fontes de cada indicador (o que faltar sai
    `null` e o nome em `restricted`). Construtor, visões, exportações e envios exigem também `reports.*` (abaixo).
  - **Significado das ações de `reports` (A1, vale para toda a F6):** `view` = abrir a biblioteca e o que foi
    compartilhado (cada relatório ainda exige o acesso da fonte), salvar visão **privada**, exportar o que vê (auditado),
    ver as próprias exportações e os envios de que é destinatário; `create` = criar relatório personalizado, visão e
    pedido de envio (nasce "aguardando autorização"); `edit` = editar o que criou (`ownOnly`) ou qualquer um (sem
    `ownOnly`) — **compartilhar com a empresa exige `edit` sem `ownOnly`** + confirmação vinculada (`previewHash`; mudou
    → `409 REPORT_PREVIEW_STALE`); `delete` = arquivar (nunca apagar linha); `approve` = autorizar envio, pausar/retomar
    envio de outro, ver todos os agendamentos; `ownOnly` = só as próprias definições, visões, exportações e
    agendamentos.
  - **Presets (decisão 14):** dono e administrador = tudo, livre; financeiro e contador = `view`, `create`, `edit`,
    `delete` **ownOnly** (criam relatórios e visões próprias; não compartilham nem autorizam envio); somente leitura =
    `view`; vendedor, comprador, estoquista, caixa, técnico e atendente continuam **sem** `reports` (veem os relatórios
    das suas telas). Nenhuma ação que um preset já tinha é removida.
  - **Decisão 3:** o relatório **sempre roda com o acesso de quem o vê** — quem abre a visão, quem recebe o envio.
    Compartilhar só compartilha a **configuração** (filtros, colunas, comparação), nunca a permissão. A tela avisa
    "parcial pelo seu acesso".
  - **Decisão 11:** relatórios por **empresa ativa**; consolidação de várias empresas do mesmo inquilino fica para a F8.
- **Motivo.** Impedir escalada de privilégio por compartilhamento e vazamento por relatório (risco 3 do plano); o 403
  antes de ler impede descobrir regra de validação ou existência de id por tentativa.
- **Alternativa rejeitada.** Visão compartilhada executada com o acesso de quem a criou (o vendedor veria o que o dono
  vê); financeiro compartilhando sozinho (opção da PEND-95); consolidação de grupo na F6 (opção da PEND-92).
- **Custo se estiver errado.** O mesmo relatório mostra números diferentes a pessoas diferentes; um financeiro não
  compartilha sozinho (PEND-95); grupo com várias empresas soma fora do DZ23 (PEND-92).
- **Como testar.** B2 `report-scope.test.ts` (dono → `'all'`; membro com U1 → `['u1']`; membro sem unidade → `[]`,
  nunca `'all'` nem `null`; centro de custo → lista; sem `finance_payables` → `pagar: null`) e
  `reports-library-routes.test.ts` (sem sessão → 401; sem acesso com `from=lixo` → **403**, não 400; `companyId` de
  outra empresa → 403; `:key` inexistente e sem acesso → o mesmo 404); A1 `access-presets-f6.test.ts`; C4 `perfil com
  centro de custo recebe partial e soma só o visível`, filtro CC2 fora do escopo → 403 antes de ler; C5 `vendedora Ana
  só vê 50000`, `vendedor vê quantidade e não valor`; C2 `vendedor sem custo → 403`; D1 `visão compartilhada pelo dono,
  aberta pela vendedora Ana, mostra só 50000`; E1 `destinatário sem acesso é pulado (sem_acesso)`; H3
  `f6-matriz-acesso.test.ts` (toda rota `/api/reports/**` × 14 perfis, lista tirada do inventário) e
  `f6-isolamento-inquilino.integration.test.ts`; em todo leitor novo, `membro sem unidade não vê registro de unidade`.

### 2.7 Construtor sobre conjuntos de dados declarados (decisão 2)

- **Decisão.** O usuário monta relatório escolhendo de **listas fechadas**; nunca escreve SQL, fórmula nem nome de
  campo.
  - **Conjunto de dados** (`Dataset`, `reports/builder/dataset.types.ts`, B3): `key`, `label`, `module`, `access`,
    `base(scope)` (FROM + JOIN + WHERE de inquilino, empresa, unidade, "só os seus" e centro de custo), `periodColumn` e
    `periodBasis`, `dimensions` (`texto | data | mes | inteiro`, SQL fixo), `measures` (cada uma ligada a uma métrica do
    catálogo por `metricKey`; agregação em lista fechada: `sum`, `count`, `count distinct`) e `filters` (`em_lista`,
    `igual`, `intervalo_data`, `texto_contem`). Conjuntos da F6: `vendas_itens`, `titulos_financeiros`,
    `movimentos_estoque`, `compras_recebimentos`, `contratos`. `vendas_itens` usa a regra de contagem única da C5
    (`salesBaseExcludingMirrors`) a partir da D1; até lá (onda 2) a base é só `sales_documents`, com a limitação escrita.
  - **Definição do usuário** = JSON validado por zod estrito (`reportDefinitionSchema`): `dataset`, `dimensions` (0–2),
    `measures` (1–6), `filters` (0–10), `sort`, `period` (`preset` ou `from`/`to`), `comparison`. Inválida →
    `400 REPORT_DEFINITION_INVALID` (só para quem tem acesso; quem não tem recebe 403 antes).
  - **Compilador** (`compileDefinition`, `reports/builder/compile.ts`): gera SQL **parametrizado** com `sql` do drizzle;
    identificadores vêm só do conjunto; **todo valor é parâmetro** (`$n`). O escopo do conjunto entra sempre com `AND`.
  - **Proibido:** texto do usuário concatenado no SQL; dimensão, medida ou filtro fora do conjunto; mais de 2 dimensões;
    `sort` por coluna que não está no resultado; função de agregação livre; filtro de unidade que **amplie** o escopo;
    medida de custo para quem não vê custo (`403 REPORT_DATASET_DENIED` na compilação).
  - **Definições versionadas** (`report_definitions` + `report_definition_versions` só-inserção, B1/D1), privadas ou da
    empresa; `PATCH` com `expectedVersion` velho → `409 REPORT_CONCURRENT_UPDATE`; `DELETE` = arquivar; definição até
    16 kB. **Visões salvas** (`report_saved_views`) guardam filtros e comparação de um relatório da biblioteca **ou** de
    uma definição; executadas com o acesso de quem abre (§2.6).
- **Motivo.** Segurança (injeção de SQL e vazamento por coluna) e semântica (cada medida é uma métrica do catálogo, com
  origem e base declaradas).
- **Alternativa rejeitada.** SQL do usuário, fórmula livre ou campo arbitrário (inclusive "métrica criada pelo usuário
  com fórmula livre", fora desta fase).
- **Custo se estiver errado.** O usuário não cria métrica nova: pede uma (PEND-97 lista as que a dona quiser).
- **Como testar.** B3 `report-definition-schema.test.ts` (dimensão `"produto; DROP TABLE x"` → 400; 3 dimensões, 0
  medidas e campo desconhecido → inválido); `report-compile.test.ts` (o SQL não contém `'2026-12-01'` literal, contém
  `$n`; `em_lista` com 3 ids → 3 parâmetros; "só os seus" → condição do dono com `actorId` como parâmetro; membro sem
  unidade em `movimentos_estoque` → `business_unit_id IS NULL`; sem custo pedindo `valor_estoque` →
  `REPORT_DATASET_DENIED`; unidade fora do escopo → 403); `report-datasets.test.ts`; D1 `definição por produto soma
  62000` (P1 `42000` com 3,000 un; P2 `20000` com 1,000 un), `PATCH com expectedVersion velho → 409`, `definição de outra
  empresa → 404`, idempotência e trilha `reports.definition.created/updated/shared/archived`.

### 2.8 Exportação (decisões 12 e 13)

- **Decisão.**
  - **Formatos:** CSV (dados, abre no Excel pt-BR), XLSX (planilha com números de verdade) e PDF (leitura e envio). Sem
    ODS.
  - **Células tipadas** (`reports/export/cells.ts`, A5): o tipo da coluna decide a célula. Centavos por divisão inteira
    e resto (nunca `cents / 100`), acima de 2⁵³ → `REPORT_VALUE_UNSAFE`; milésimos e pontos-base idem; valor de tipo
    errado (texto em coluna `centavos`) → `REPORT_EXPORT_CELL_TYPE`.
  - **Proteção de fórmula só em texto:** texto que começa com `=`, `+`, `-`, `@`, TAB ou CR ganha aspa simples; **número
    nunca** (um negativo continua número).
  - **CSV:** BOM (`\uFEFF`), separador `;`, CRLF, cabeçalho com os rótulos, aspas quando o texto tem `;`, aspas ou
    quebra; `null` → vazio; data em `DD/MM/AAAA`.
  - **XLSX:** escritor próprio (zip + XML, `zlib.deflateRawSync`, sem dependência nova), `inlineStr` para texto, números
    tipados com `numFmt` (`#,##0.00` para centavos, `0.00%` para pontos-base, `#,##0.000` para milésimos), **nenhum
    `<f>`** no arquivo, nome de aba saneado (sem `/`, até 31 caracteres).
  - **PDF:** `pdf-lib` (dependência nova pela junção da E2, mesma versão da raiz), A4 paisagem, Helvetica, cabeçalho
    repetido a cada página, rodapé "DRE gerencial — não é demonstração contábil" quando for a DRE, conferência e
    limitações impressas; caractere fora do WinAnsi substituído de forma documentada.
  - **Determinismo:** mesmo conteúdo → mesmo SHA-256 (zip com data fixa 1980-01-01; PDF com `CreationDate`/`ModDate` =
    `generatedAt` e produtor "DZ23").
  - **Na hora × assíncrona (decisão 12):** até 5.000 linhas na hora; acima → `422 REPORT_EXPORT_TOO_LARGE_SYNC` com a
    próxima ação "pedir exportação" e `POST /api/reports/exports` (`202`, idempotente) gerado no `worker:relatorios`
    (lease, relógio injetado, saúde degradada sem laço apertado) numa leitura `REPEATABLE READ` com o acesso do pedido
    **reconferido na hora** (perdeu acesso → `falhou: sem_acesso`).
  - **Storage e download:** arquivo com chave `tenants/<tenant>/companies/<company>/reports/exports/<id>.<ext>`
    (`ObjectKeyBuilder`); `report_exports` com RLS; download só pela rota autenticada que confere inquilino, empresa, dono
    do pedido **e o acesso ao relatório de novo**, e só então devolve URL assinada de 5 min; expirado →
    `410 REPORT_EXPORT_EXPIRED`.
  - **Expiração:** 7 dias; a rotina `limpeza-exportacoes` (diária às 03:30 do dia de negócio) apaga o objeto e marca
    `expirado`. Classe nova `exportacao_relatorio` na matriz de guarda (7 dias, PEND-94). Pessoa anonimizada sai
    anonimizada (o relatório lê o mesmo campo já anonimizado).
  - **Trilha:** `reports.export.created` (relatório, versão da definição, filtros normalizados + `filters_hash`, formato,
    `row_count`, `byte_size`, `sha256`), `reports.export.downloaded`, `reports.export.expired` — **nunca o conteúdo**.
- **Motivo.** Risco 4 do plano: CSV que abre fórmula no Excel (`=HYPERLINK(...)` no nome do cliente), número negativo
  virando texto, exportação sem trilha, arquivo que nunca expira, exportação grande travando a API, arquivo de outra
  empresa baixável por id ou chave.
- **Alternativa rejeitada.** CSV gerado no navegador (como `ReportsPage.tsx` faz hoje: vírgula, sem proteção de
  fórmula, sem trilha); biblioteca de planilha nova como dependência; toda exportação na hora; ODS.
- **Custo se estiver errado.** Arquivo grande pede um minuto (worker); prazo de guarda de 7 dias pode não ser o que a
  dona quer (PEND-94).
- **Como testar.** A5 `report-export-cells.test.ts` (`centsToDecimalString(-123456, ',')` → `'-1234,56'`; `(5, ',')` →
  `'0,05'`; `(-5, ',')` → `'-0,05'`; `(100000000, '.')` → `'1000000.00'`; `qtyMilliToDecimalString(1500, ',')` →
  `'1,500'`; `bpToPercentString(2000, ',')` → `'20,00'`; `(-6667, ',')` → `'-66,67'`; `protectText('=SOMA(A1)')` →
  `"'=SOMA(A1)"`; `protectText('-desconto')` → `"'-desconto"`; `2 ** 53` lança); `report-csv-writer.test.ts` (a linha
  `{cliente:'=HYPERLINK("x")', valor:-123456, qtd:1500, margem:2000, dia:'2026-12-21'}` vira
  `"'=HYPERLINK(""x"")";-1234,56;1,500;20,00;21/12/2026`); `report-zip-writer.test.ts` (`crc32('123456789')` →
  `0xCBF43926`; duas gerações → mesmo SHA-256); `report-xlsx-writer.test.ts` (`-123456` centavos →
  `<c r="B2" s="1"><v>-1234.56</v></c>`; `2000` bp → `<v>0.2</v>`; `1500` milésimos → `<v>1.5</v>`; nenhum `<f>`;
  5.000 × 6 em menos de 2 s); E2 `report-pdf-writer.test.ts` ("R$ 400,00", "Conferência: diferença R$ 0,00", 1.200
  linhas com cabeçalho repetido, mesmo SHA-256); D2 `CSV na hora grava reports.export.created com sha256 igual ao do
  arquivo e sem linhas na trilha`, `5.001 linhas → 422 na hora; POST /exports → 202`, `empresa B não lista nem baixa a
  exportação da A (404)`, `download depois de perder o acesso → 403`, `expirada → 410`, `chave do objeto tem
  tenants/<A>/companies/<A>/reports/exports/`, `pessoa anonimizada sai anonimizada no CSV`, corrida de dois workers →
  um gera.

### 2.9 Envio agendado (decisões 4, 5 e 6)

- **Decisão.**
  - **Estados:** `aguardando_autorizacao → ativo ⇄ pausado → encerrado`; `ativo → suspenso` (dono sem `reports.create`,
    fora da empresa ou fonte arquivada). Qualquer `PATCH` cria nova versão e volta a `aguardando_autorizacao` (nenhuma
    entrega até nova autorização); retomar exige autorização de novo se a versão mudou.
  - **Autorização vinculada (decisão 5, regra 6, Plano §18.16):** só quem tem `reports.approve` (dono e administrador;
    o dono pode autorizar o próprio), com **prévia** (`POST /:id/authorization/preview` → fonte, filtros, formato,
    frequência, próximas 3 ocorrências, destinatários) e `previewHash`; mudou depois da prévia →
    `409 REPORT_PREVIEW_STALE`. **Nenhuma rotina, Sofia ou automação autoriza envio.**
  - **Destinatários (decisão 4):** só **membros ativos da empresa**, 1 a 20; de outra empresa →
    `422 REPORT_SCHEDULE_RECIPIENT_INVALID`. A lista válida é a da versão autorizada (`report_schedule_recipients`
    só-inserção por versão).
  - **Ocorrências no fuso:** frequência `diaria | semanal | mensal` (`weekday` 1–7; `month_day` 1–28), `local_time` e
    `time_zone` da empresa; `occurrence_key` = `AAAA-MM-DDTHH:MM` local.
  - **Ocorrência perdida (decisão 6):** se o worker ficou parado, manda **só a mais recente** e registra as anteriores
    como `pulada: ocorrencia_perdida`.
  - **Idempotência:** uma entrega por `(schedule_id, occurrence_key, recipient_user_id)`, garantida por **índice único**
    no banco (`report_deliveries`, só-inserção); a rotina reserva por `INSERT … ON CONFLICT DO NOTHING` (conflito = já
    tratada). Erro `uncertain` do canal → `incerta`, e `incerta` **nunca** reenvia a mesma ocorrência.
  - **Acesso por destinatário:** o arquivo é gerado **com o acesso de cada destinatário** (§2.6); sem acesso →
    `pulada: sem_acesso`, sem e-mail. Antes de cada rodada a rotina reconfere o dono (perdeu acesso → `suspenso` +
    trilha + sino).
  - **E-mail só com o link (decisão 4):** assunto "Relatório <nome> — <período>", corpo com o nome, o período e o link
    `…/dashboard/relatorios?aba=exportacoes&id=<id>`; **sem valor, sem linha, sem anexo**; o arquivo fica dentro do DZ23,
    atrás do login. Grava `enviada` com `provider_message_id` e `body_sha256`.
  - **Provedor:** porta `MessageChannel` da F3 (`channel.port.ts:42`, sem alterar), adaptador de e-mail da conexão da
    empresa (`resend`/`smtp`) ou simulador de mensagens (porta 4660, `channel.port.ts:115`); variável
    `REPORTS_EMAIL_PROVIDER` (`conexao | simulador | none`); **produção recusa simulador**
    (`REPORTS_SIMULATOR_IN_PRODUCTION`) e o simulador só em loopback. Sem conexão de e-mail → `pulada: sem_provedor`
    (visível) e "Pronto, aguardando credencial" (PEND-91). Simulação nunca vira PASS de prova real.
  - **Trilha:** `reports.schedule.created|edited|authorized|paused|resumed|suspended` e `reports.delivery.*`.
- **Motivo.** E-mail é canal sem controle de acesso; envio é efeito externo que exige pessoa (regra 6); reinício de
  worker não pode duplicar nem disparar rajada de e-mails velhos (risco 5 do plano).
- **Alternativa rejeitada.** E-mail para fora da empresa e anexo do arquivo (opções das PEND-89 e PEND-90);
  autorização sem prévia vinculada; reenvio em lote das ocorrências perdidas; WhatsApp ou SMS (fora desta fase: exige
  modelo aprovado, F7).
- **Custo se estiver errado.** Quem quer o arquivo anexado ou mandar para o contador externo sem login espera a decisão
  da dona (PEND-89, PEND-90); mais um clique para autorizar; quem queria todas as ocorrências perdidas baixa pela tela
  (as puladas aparecem).
- **Como testar.** E1 `report-schedule-occurrences.test.ts` (semanal, segunda, 08:00, `America/Sao_Paulo`, depois de
  `2026-12-20T12:00:00Z` → `2026-12-21T11:00:00Z`, `2026-12-28T11:00:00Z`, `2027-01-04T11:00:00Z`; mensal dia 28 a partir
  de 2027-02-01 → `2027-02-28T11:00:00Z`; diária 07:30 → `10:30Z`; última entrega `2026-12-21T08:00`, agora
  `2027-01-11T12:00:00Z` → envia só `2027-01-11T08:00`, puladas `2026-12-28T08:00` e `2027-01-04T08:00`);
  `report-delivery-job.test.ts` (1ª rodada → 2 e-mails; 2ª e 3ª → 0 novos; destinatário sem `purchases.view` → `pulada:
  sem_acesso`; corpo não casa com `/R\$\s?\d/` nem com `50000`/`500,00`; dono sem `reports.create` → `suspenso`;
  `uncertain` → `incerta` sem reenvio); `report-schedule-service.test.ts` (autorizar sem `approve` → 403;
  `previewHash` antigo → 409; `PATCH` de destinatário → volta a aguardar; 21 destinatários → 422);
  `f6-producao-recusa-simulador.test.ts`; `report-email.contract.test.ts` (`idempotencyKey` =
  `report-delivery:<id da entrega>`; provedor real só com variável de sandbox, senão `skip` "aguardando credencial");
  integração `f6-envios.integration.test.ts` (duas rodadas simultâneas → 1 entrega por destinatário); B1 segunda entrega
  com a mesma chave → `23505`.

### 2.10 Desempenho e leitura segura (decisão 15)

- **Decisão.**
  - Cada execução numa transação **`READ ONLY` `REPEATABLE READ`** (um retrato coerente para total e conferência) com
    `SET LOCAL statement_timeout` (padrão 15 s; estourou → `503 REPORT_TIMEOUT` "O relatório demorou demais. Escolha um
    período menor ou menos filtros.").
  - **Uma conexão por execução** (nenhum `withTenantScope` aninhado nem `this.database` em função que recebe `tx`;
    `f5-sem-segunda-conexao.test.ts` passa a varrer `reports/`).
  - `ORDER BY` total terminando em `id` (ou na chave do grupo); `page`/`pageSize` até 500 (`501` →
    `400 REPORT_PAGE_INVALID`) ou cursor por chave nas listas de detalhe; limites de período por relatório (§2.4) e de
    linhas na exportação na hora (§2.8).
  - **Orçamento (H2):** com o volume sintético (empresa `SINTETICO-VOLUME`: 200.000 lançamentos do razão financeiro,
    100.000 vendas com 300.000 itens, 300.000 movimentos de estoque, 20.000 pedidos de compra, 2.000 contratos, em 24
    meses, semente fixa), cada relatório da biblioteca e o conjunto `vendas_itens`, 12 meses, 5 execuções:
    **p95 < 2.000 ms**; `EXPLAIN` sem `Seq Scan` em `fin_ledger_entries`, `sales_documents`, `sales_document_items`,
    `inventory_stock_movements` e `purchase_receipts`; página 1 e página 200 na mesma ordem de grandeza; exportação de
    50.000 linhas pelo worker em menos de 60 s e com menos de 512 MB (escrita em fluxo). Índices só os que o `EXPLAIN`
    provar, um por migração, `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (`20261221000300…000390`).
  - **Sem cubo (decisão 15):** nenhuma tabela de agregado na F6; tudo calculado na consulta com índices. Se o orçamento
    falhar com o volume sintético, o H2 **propõe por escrito** visão materializada ao coordenador antes de criar.
- **Motivo.** Agregado é fonte nova que pode divergir da transacional — o contrário do aceite "cada total reconcilia".
  `REPEATABLE READ` garante que o total e a conferência veem o mesmo retrato.
- **Alternativa rejeitada.** Tabela de agregado (cubo) ou visão materializada criada de saída; `OFFSET` grande em lista
  de detalhe; leitura sem tempo-limite.
- **Custo se estiver errado.** Consultas de 12 meses mais pesadas (medidas no H2).
- **Como testar.** B2 `f6-motor-relatorios.integration.test.ts` (`pg_sleep(1)` com `statementTimeoutMs: 50` →
  `REPORT_TIMEOUT` em português e conexão limpa; escrita dentro do `runReport` → `25006`; duas leituras com escrita
  concorrente no meio veem o mesmo retrato; pool de 1 não trava); `report-runner.test.ts` (`pageSize 501` →
  `REPORT_PAGE_INVALID`; desempate por `id`); H2 `f6-desempenho-relatorios.integration.test.ts` e
  `f6-planos-de-execucao.integration.test.ts` (com `REPORTS_VOLUME_TEST=1`, fora do `test:rapido`).

### 2.11 Indicadores estimados e Saúde do cliente (decisão 10)

- **Decisão.**
  - Nenhum indicador "aproximado" sem o selo **Estimativa** (`estimate: true`) e a limitação escrita (§2.2, regra 3).
  - A **Saúde do cliente** vai para o servidor (`GET /api/reports/indicators/customer-health`, I2) com
    `estimate: true`: `score` inteiro 0–100, `faixa`, fatores `engajamento`, `financeiro`, `atendimento`, `recencia`
    (valor e peso). Fórmula = a de hoje (`healthScoreStore.ts:116-223`, mesmos fatores e neutro 50), agora com **pesos
    inteiros da empresa** (soma 100; configuração `health-score-settings` que já existe em `workspace_records`) e
    arredondamento NBR 5891; ajuste manual por cliente continua (gravado na configuração da empresa, com trilha).
  - Limitações escritas: "Estimativa. Atendimento medido pelo prazo de resposta das conversas; o DZ23 não tem NPS.";
    "Fator sem dado vale 50 (neutro).". Fator financeiro só com `finance_receivables.view` livre; senão neutro **e** a
    limitação diz isso (`restricted`).
  - O navegador deixa de calcular (`healthScoreStore.ts` fica só com preferência de tela); a tela mostra o selo e o
    painel de limitações. Métricas do Início e da Inteligência operacional que já são do servidor entram no catálogo
    **sem mudar o cálculo**; rótulo semanticamente errado (ex.: "Receita" para recebido) é corrigido **só no rótulo**,
    com teste e ruling.
- **Motivo.** "Nenhum indicador é inventado ou semanticamente incorreto" (aceite do GOAL §12); hoje a Saúde do cliente
  é calculada no navegador com "suporte aproximado" sem selo e pesos por pessoa.
- **Alternativa rejeitada.** Manter o cálculo no navegador; desligar o indicador ou redefini-lo com NPS real (opções da
  PEND-96; NPS é da F7).
- **Custo se estiver errado.** Pesos guardados no navegador de cada pessoa se perdem (a tela oferece "trazer meus
  pesos" uma vez) → PEND-96.
- **Como testar.** I2 `customer-health-service.test.ts` (fatores 80/60/50/40 e pesos 30/30/20/20 → `score 60`; pesos
  25/25/25/25 com fatores 81/60/50/40 → 5775 ÷ 100 = 57,75 → `58`; cliente sem dado → `50` e as quatro limitações de
  fator neutro; sem `finance_receivables` → fator financeiro neutro e `restricted`; `estimate: true`);
  `src/pages/HealthScorePage.test.tsx` (selo "Estimativa", painel de limitações, nenhum cálculo pela varredura
  `sem-calculo-relatorios`); `report-catalog-inicio.test.ts` (as 6 métricas do Início no catálogo).

### 2.12 Telas: nenhum cálculo no navegador e menu enxuto (DEC-63)

- **Decisão.** Total, subtotal, variação, percentual, média, margem e conferência vêm do servidor; a tela só formata
  (`formatBRL`, `DD/MM/AAAA`, pontos-base → "20,00 %"); gráfico só desenha pontos prontos. **Nenhum item novo no menu**:
  "Relatórios" (`/dashboard/relatorios`) vira o hub com abas Biblioteca · Meus relatórios · Visões salvas · Exportações ·
  Envios agendados; a biblioteca mostra só os relatórios dos módulos ligados e que o perfil pode abrir (ramo serviços sem
  estoque não vê Estoque, CMV nem Compras). Mensagens em português, erro sempre `{ code, message }` com próxima ação,
  prefixo `REPORT_*`.
- **Motivo.** Backend é autoridade (GOAL §5 princípio 6); DEC-63 e DEC-68.
- **Alternativa rejeitada.** Somar no navegador (como `ReportsPage.tsx` faz hoje) e um item de menu por relatório.
- **Custo se estiver errado.** Nenhum relevante.
- **Como testar.** F1/L1 `src/features/reports/sem-calculo-relatorios.test.ts`; `menu-ramo.test.ts`;
  `biblioteca-por-ramo.test.tsx`; `expectNoAxeViolations`; 390 px sem rolagem horizontal.

## 3. Alternativas descartadas (resumo)

| Alternativa | Por que não |
|---|---|
| Recalcular DRE, fluxo, vendas e estoque em leitores novos | Dois números para a mesma pergunta; fere a fonte única (§2.1). |
| SQL, fórmula ou campo livre no construtor | Injeção, vazamento por coluna e métrica sem semântica (§2.7). |
| Visão compartilhada com o acesso de quem criou | Escalada de privilégio (§2.6). |
| E-mail com anexo ou para fora da empresa | Canal sem controle de acesso (§2.9; PEND-89, PEND-90). |
| Reenviar em lote as ocorrências perdidas | Rajada de e-mails velhos (§2.9). |
| Percentual em ponto flutuante; base 0 = 0 % ou infinito | Número inventado (§2.4). |
| Tabela de agregado (cubo) | Fonte nova que pode divergir (§2.10). |
| ODS; biblioteca de planilha como dependência | Sem pedido; XLSX próprio basta (§2.8). |
| Consolidação multiempresa na F6 | É da F8 com o BPO (§2.6; PEND-92). |
| Demonstrações contábeis (balanço, DRE contábil, livro de inventário) | F8; a DRE da F6 é gerencial (§2.2, regra 5). |
| WhatsApp ou SMS no envio agendado | Exige modelo aprovado (F7). |
| Conector para BI externo | API pública (F7). |
| Previsão estatística de vendas | Sem fonte no GOAL §12. |

## 4. O que fica para a dona e o contador

| Pendência | Pergunta | Proposta desta ADR | O que muda se a resposta for outra |
|---|---|---|---|
| **PEND-89** (dona) | Envio agendado para fora da empresa? | Só membros ativos (§2.9) | Destinatário externo com aprovação do dono e trilha; muda a validação de destinatário e a autorização. |
| **PEND-90** (dona) | Anexar o arquivo no e-mail? | Só o link, com login (§2.9) | O corpo passa a levar anexo; a regra "corpo sem número" deixa de valer para o anexo. |
| **PEND-91** (dona) | Provedor de e-mail real da empresa | Simulador até a credencial (§2.9) | REQ-F6-021 sai de `BLOCKED_BY_EXTERNAL_DEPENDENCY` com a prova real. |
| **PEND-92** (dona) | Relatório consolidado de várias empresas | F8 com o BPO (§2.6) | Escopo do relatório ganha grupo de empresas. |
| **PEND-93** (dona + contador) | Definições de margem bruta gerencial e ticket médio (pelo líquido de devoluções, com a venda devolvida no divisor do ticket), inadimplência, PMR/PMP e mensalização de contratos | As da §2.3 | Troca localizada na fórmula do catálogo e no leitor do indicador. |
| **PEND-94** (dona + advogado) | Prazo de guarda dos arquivos exportados | 7 dias (§2.8) | Muda a rotina `limpeza-exportacoes` e a matriz de guarda. |
| **PEND-95** (dona) | Quem cria e compartilha relatórios | Financeiro/contador criam os seus; só dono/admin compartilham e autorizam (§2.6) | Muda só o preset (A1). |
| **PEND-96** (dona) | Saúde do cliente: fatores, pesos, visibilidade | Manter com selo Estimativa (§2.11) | Desligar ou redefinir com NPS real (F7). |
| **PEND-97** (dona) | Ratificar as decisões 1–15 e pedir métricas novas | Ratificar | Cada decisão está isolada numa seção desta ADR. |

Herdadas que tocam a F6: PEND-07 (matriz de guarda), PEND-31/78/79 (validação do contador das regras que alimentam CMV e
custos), PEND-09 (complementar do Qwen), PEND-10 (proteção do `main`), PEND-12 (ratificar a NBR 5891).

## 5. Contrato para as tarefas (o que cada uma faz com esta ADR)

| Tarefa | Usa | Observação desta ADR |
|---|---|---|
| A1 | §2.6 | Significado das ações de `reports` e presets (decisão 14). |
| A3 | §2.2, §2.4, §2.5 | `businessDateIn` reaproveita `businessDateOf` (`business-date.ts:85`) em vez de duplicar (§6, A-07). Regras do `validateCatalog` conforme §2.2, com as ressalvas da §6. |
| A5, E2, D2 | §2.8 | `ExportColumnKind` = `ColumnKind`; determinismo por SHA-256. |
| B1 | §2.7, §2.8, §2.9 | Estados e chaves únicas iguais aos desta ADR (CHECK = serviço = rótulo da tela). |
| B2 | §2.4, §2.5, §2.6, §2.10 | Escopo único, ordem 403 → validação → leitura, leitura segura. |
| B3, D1 | §2.7 | Lista fechada; `vendas_itens` com `salesBaseExcludingMirrors` a partir da D1. |
| C1–C6, I1, I2 | §2.1, §2.2, §2.3, §2.5 | Métricas no catálogo com uma base; bloco de conferência; exemplos da §2.3 como teste. Resolver antes as lacunas A-01 a A-05 que tocam a tarefa. |
| E1 | §2.9 | Ocorrências pelo fuso com `zonedInstant` (`business-date.ts:106`), sem duplicar. |
| H1 | §2.5 | SQL independente do leitor; nunca corrige. |
| H2 | §2.10 | Orçamento e "sem cubo". |
| H3 | §2.6 | Matriz completa a partir do inventário de rotas. |
| F1–F3, L1 | §2.12 | Nenhum cálculo no navegador; menu enxuto. |

## 6. Lacunas e achados

Encontrados na revisão cruzada desta ADR com o plano e o código. Nenhum foi decidido aqui (o plano não decidiu);
todos vão ao coordenador antes da tarefa que os toca.

| ID | Severidade | Achado | Prova | Encaminhamento |
|---|---|---|---|---|
| A-01 | MÉDIO | A regra 4 do `validateCatalog` ("Receita" só com `competencia`) recusa a métrica `contratos_receita_recorrente_mensal` da C3 (base `posicao`, rótulo natural "Receita recorrente mensal"), repetida no indicador da C6. | plano, A3 (regras do `validateCatalog`) × C3 (métricas) × C6 (indicadores) | Antes da C3 (onda 3): ou rótulo sem a palavra "Receita", ou exceção nomeada e testada na regra. A C6 testa o catálogo inteiro e falharia. |
| A-02 | MÉDIO | A regra 6 ("Recebido" só com `caixa`) conflita com `compras_recebido` e `compras_recebido_liquido` da C1 (base `movimento`, recebimento físico de mercadoria) se o rótulo usar "Recebido". | plano, A3 × C1 | Antes da C1 (onda 2): rótulo da C1 sem "Recebido" (o sentido é entrada de mercadoria, não dinheiro) ou regra restrita ao domínio financeiro, com teste. |
| A-03 | MÉDIO | `dre_resultado` serve à DRE nas duas bases (`competencia` e `caixa`, filtro `basis` da C4), mas a §2.2 exige uma base por métrica. | plano, C4 (filtro `basis` e lista de métricas) × A3 (`basis` único) | Antes da C4 (onda 3): uma chave por base (como já é feito em `dre_receita_bruta` × `dre_caixa_entradas`), ou declarar que `dre_resultado` é só competência. |
| A-04 | MÉDIO | A margem bruta gerencial combina faturamento (`emissao`) e CMV (`movimento`); `MetricDefinition` aceita uma base, e o teste "nenhuma métrica mistura bases" não diz como tratar indicador derivado. | plano, decisão 9 × A3 (`MetricDefinition.basis`) × C6 | Antes da C6 (onda 4): o coordenador define a base declarada do indicador derivado (ou um campo de bases de origem), com a limitação escrita. |
| A-05 | BAIXO | O plano dá a fórmula mas não a base de período de `inadimplencia_bp`, `pmr_dias`, `pmp_dias`, `giro_estoque` e `cobertura_dias`. | plano, C6 | A C6 declara e o coordenador confere na junção do catálogo; giro e cobertura herdam a base da F5-B7. |
| A-06 | INFORMATIVO | "Contas a pagar" está na tabela semântica pedida, mas nenhuma tarefa da F6 cria uma métrica de total de contas a pagar em aberto; o número existe no conjunto `titulos_financeiros` (B3), no previsto de saídas do fluxo (C4) e na base do PMP (C6). | plano, A2 item 3 × lista de métricas das C*/I* | Registrado; métrica nova, se a dona quiser, entra pela PEND-97. |
| A-07 | BAIXO | A A3 declara `businessDateIn(instant, timeZone)`, e o E1 calcula ocorrências no fuso; `backend/shared/src/business-date.ts` já tem `businessDateOf` (`:85`) e `zonedInstant` (`:106`), a "função única" da ADR-0002 §2.3. | `business-date.ts:85`, `:106`; ADR-0002 `:69-72` | A A3 e o E1 reaproveitam (importam) em vez de duplicar, conforme a regra "reaproveitar, não reescrever" do plano. |
| A-08 | INFORMATIVO | "Faturamento" só com `emissao` (regra 6) também alcança `contratos_faturado` (base `competencia`) se o rótulo usar "Faturamento". | plano, A3 × C3 | A C3 usa rótulo com "Faturado de contratos" ou equivalente; o `validateCatalog` confere. |
| A-09 | INFORMATIVO | Métricas do Início (`revenue_received`, `receivables_open` e outras) podem ter rótulo hoje que a regra 4 recusaria. | plano, I2 | Já previsto: a I2 corrige só o rótulo, com teste e ruling. |

**Decisões do coordenador sobre estas lacunas** (LEDGER, 2026-12-21; não são decisões desta ADR, que só as registra;
onde divergirem do plano, valem estas):

- **R-F6-02** (A-01, A-09): "Receita" proíbe só a base `caixa`; `competencia` e `posicao` são aceitas.
- **R-F6-03** (A-02): "Recebido" exige base `caixa` e vale só para métricas de dinheiro; a métrica de compras chama
  "Entradas de mercadoria".
- **R-F6-04** (A-03): uma métrica pode aceitar várias bases (ex.: `dre_resultado`); o resultado informa a base usada.
- **R-F6-05** (A-04): métricas compostas usam a base de cada componente (ex.: margem bruta).
- **R-F6-06** (A-07): datas reaproveitam `backend/shared/src/business-date.ts`.
- **R-F6-65** (revisão final da F6): ticket médio e margem usam o faturamento líquido de devoluções; o faturamento continua bruto, com as
  devoluções à parte.
- **R-F6-84** (revisão separada do catálogo): (a) "Automações configuradas" conta só as regras cadastradas; (b) PMR e PMP só com baixas em que
  houve dinheiro; (c) `contacts_created` chama "Novos clientes"; (d) no construtor de estoque, o movimento de antes da abertura (sem depósito)
  aparece e não soma, porque o saldo dele já está na abertura; (e) o faturamento por item do construtor é a soma dos itens, sem frete e outros
  custos, com métrica própria (`vendas_itens_faturamento`); (f) "Faturas do período" conta também as parcelas canceladas e renegociadas.
- **R-F6-86** (dúvidas da mesma revisão): (a) todo percentual de relatório arredonda pela NBR 5891 (meio para o par), inclusive o da
  linha da DRE, a variação do Início e a curva ABC; a tela da DRE mostra os pontos-base exatos, com duas casas, sem arredondar de novo; (b) no
  construtor, a medida `faturamento_liquido` (a chave não muda) aparece como "Faturamento após descontos" e a explicação diz que as devoluções
  não estão descontadas; (c) no conjunto `movimentos_estoque`, com contagem cega ativa na empresa, o resultado de quem não aprova inventário sai
  `partial` + `blindCount`, com qualquer filtro ou período: o sinal não diz qual produto nem quantos.
- **R-F6-87** (textos das métricas, só texto): (a) cada métrica tem o seu texto de período em `backend/shared/src/report-metric-texts.ts`, usado
  pelo painel "Sobre esta métrica"; (b) o recebido avisa que a venda do caixa em cartão, vale, voucher ou link conta no dia da venda, antes do
  repasse; (c) a venda do caixa feita sem internet conta no dia em que chegou ao servidor; (d) a margem bruta mostra, junto do número, o aviso de
  que o faturamento inclui serviço e frete e o CMV não; (e) o nome da métrica é o do catálogo em toda coluna, medida, cartão e arquivo.

## 7. Consequências

- Todo número da F6 tem uma origem, uma fórmula, uma base e uma limitação escritas, verificadas por teste; a tela mostra
  "Sobre esta métrica"; os sinônimos proibidos pelo GOAL §9 ficam com chaves e rótulos distintos.
- DRE, fluxo, vendas, caixa e indicadores de estoque são os mesmos números das telas de origem (equivalência), e todo
  relatório traz conferência; a rotina diária acusa divergência sem corrigir nada.
- O acesso é o da fonte e o de quem vê: compartilhar não empresta permissão; exportação e envio são reconferidos na
  hora; ids de outra empresa somem como inexistentes.
- Exportação e envio deixam trilha com hash e sem conteúdo; arquivos expiram; o e-mail não carrega número.
- O que é escolha de negócio (destinatário externo, anexo, provedor, consolidação, definições dos indicadores, guarda,
  presets, Saúde do cliente) está nas PEND-89 a PEND-97, cada uma isolada numa seção.
- As lacunas A-01 a A-05 precisam de decisão do coordenador antes das tarefas C1, C3, C4 e C6; sem isso o
  `validateCatalog` da A3, como escrito, recusa métricas planejadas.

## 8. Testes que provam esta ADR

A3: `report-period.test.ts`, `report-compare.test.ts`, `report-compare.property.test.ts`, `report-metric-catalog.test.ts`,
`f6-relatorios-so-leem.test.ts`, `f5-sem-segunda-conexao.test.ts` (com `reports/`). A1: `access-presets-f6.test.ts`,
`f6-acesso-relatorios-migration.test.ts`, `f6-acesso-relatorios.integration.test.ts`. A5: `report-export-cells.test.ts`,
`report-csv-writer.test.ts`, `report-zip-writer.test.ts`, `report-xlsx-writer.test.ts`. B1: `f6-relatorios-migration.test.ts`,
`f6-relatorios.integration.test.ts`. B2: `report-scope.test.ts`, `report-runner.test.ts`, `reports-library-routes.test.ts`,
`f6-motor-relatorios.integration.test.ts`. B3: `report-definition-schema.test.ts`, `report-compile.test.ts`,
`report-datasets.test.ts`. C1–C6: `report-purchases.test.ts`, `report-cmv.test.ts`, `report-contracts.test.ts`,
`report-dre-adapter.test.ts`, `report-cash-flow-adapter.test.ts`, `report-sales-consolidated.test.ts`,
`report-inventory-position.test.ts`, `report-kpis.test.ts`, `report-catalog-semantica.test.ts` e as integrações
`f6-relatorio-*.integration.test.ts`. D1, D2, E1, E2: os testes citados nas §2.7, §2.8 e §2.9. H1–H3, I1, I2: os
citados nas §2.5, §2.6, §2.10 e §2.11. Esta ADR não tem código: o estado dela na RTM (REQ-F6-050) só muda com a
auditoria da onda em que a C6 entrar e o CI do retrato; REQ-F6-024 e REQ-F6-025 dependem dos testes da A3 e da C6.

## 9. Lista de verificação: decisões 1–15 do plano

| Decisão do plano | Onde está nesta ADR |
|---|---|
| 1. Biblioteca por adaptadores com equivalência | §2.1 |
| 2. Construtor sobre conjuntos de dados declarados | §2.7 |
| 3. Relatório roda com o acesso de quem vê | §2.6 |
| 4. Envio só para membros ativos, e-mail só com o link | §2.9 |
| 5. Autorização por `reports.approve` com `previewHash` | §2.9 (e §2.6, ação `approve`) |
| 6. Ocorrência perdida não é reenviada em lote | §2.9 |
| 7. Percentual em pontos-base, base 0 = "sem base", base negativa pelo valor absoluto | §2.4 |
| 8. Comparação: período anterior, meses cheios, ano anterior com 29/02 | §2.4 |
| 9. Margem, inadimplência, PMR/PMP, mensalização de contrato | §2.3 (e §6, A-04/A-05) |
| 10. Saúde do cliente no servidor com selo Estimativa | §2.11 |
| 11. Relatórios por empresa ativa | §2.6 |
| 12. Exportação na hora até 5.000 linhas; expira em 7 dias | §2.8 |
| 13. Formatos CSV, XLSX e PDF; sem ODS | §2.8 |
| 14. Presets: financeiro e contador criam os seus; dono/admin compartilham e autorizam | §2.6 |
| 15. Nenhuma tabela de agregado | §2.10 |

Itens do conteúdo mínimo da tarefa A2: (1) §2.1; (2) §2.2; (3) §2.3; (4) §2.4; (5) §2.5; (6) §2.6; (7) §2.7; (8) §2.8;
(9) §2.9; (10) §2.10; (11) §2.11. Citações pedidas na revisão cruzada: `rounding.ts:28`, `money.ts:170`,
`title-visibility.ts:53`, `sales-reports.ts:307`, `pos/pos-sales-sync.ts:6`/`:60`, `channel.port.ts:42`; ADR-0001 §2.3
e §2.5 (`docs/adr/ADR-0001-dinheiro.md:52`, `:86`), ADR-0002 §2.1 e §2.3 (`docs/adr/ADR-0002-datas.md:20`, `:60`),
ADR-0003 §2.1 (`docs/adr/ADR-0003-accounting-event.md:32`), ADR-0007 §2.3, §2.12 e §2.13
(`docs/adr/ADR-0007-estoque-e-custo.md:128`, `:482`, `:511`).

## 10. Histórico

- **21/12/2026 — F6-A2.** Proposta escrita a partir do plano da F6 (decisões 1–15, regras globais e tarefas A1–J3), com
  as citações conferidas em `0d298c7a1` e as lacunas A-01 a A-09 encaminhadas ao coordenador.
