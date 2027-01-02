# ADR-0004 — Motor tributário versionado e bi-temporal, escala de alíquota e arredondamento

- **Status:** proposto (F4-A2, 09/12/2026). Vira "aceito" depois da auditoria da onda 0 da F4 (Codex + DeepSeek flash +
  Qwen, se houver cota) e do CI do retrato. A implementação é das tarefas A6 (`fiscal-math.ts`, `fiscal-dates.ts`),
  C1 (regras e snapshot), C3 (regime atual), C4 (IBS/CBS/IS) e C5 (cenários).
- **Base:** branch `dz23/f4-fiscal-notas-reforma`, HEAD `f3d91bf7` (último commit da F3). Toda citação `arquivo:linha`
  abaixo foi conferida nesse SHA.
- **Normas de referência:** GOAL V3.2 §10 ("cálculo tributário versionado e bi-temporal… data do fato
  gerador/competência, nunca `now()` do servidor"); Plano Mestre V3.1 §4.1 item 6 (o backend é a autoridade do imposto),
  §18.9 (dinheiro e datas), §18.12 (fiscal e fontes legais); plano da F4
  (`planos/2026-12-10-F4-fiscal-notas-reforma.md`, "Regras globais" e decisões 1–3, 10); ADR-0001 (dinheiro), ADR-0002
  (datas), ADR-0003 (`AccountingEvent`).
- **Resolve:** ADR-0001 L-07 na parte de **alíquota tributária**. O custo unitário com mais de 2 casas continua aberto
  (F5).
- **Requisitos:** REQ-F4-020, REQ-F4-021, REQ-F4-022.

> **Regra desta ADR sobre lei:** nenhum número de alíquota, cronograma ou regra legal aparece aqui como fato. Todo
> exemplo numérico é **SINTÉTICO** (configuração de teste, não lei). Onde a ADR depende de um ato oficial, ele aparece
> como "a confirmar na fonte oficial (K1)". Ato citado sem artigo conferido é **pista**, não fonte.

## 1. Contexto

Hoje o DZ23 não calcula imposto. O front monta o payload da nota com CFOP e CSOSN lidos de `skillFields`
(`src/services/fiscal.service.ts:172-260`), o esquema de NFS-e aceita alíquota e valor em `float`
(`backend/api/src/plugins/public-fiscal-focus.ts:65-72`) e o "vale hoje" das tabelas fiscais usa o relógio do servidor.
O dinheiro já tem regra (ADR-0001): centavos inteiros, uma função de arredondamento pela ABNT NBR 5891
(`backend/shared/src/rounding.ts:28-36`) e rateio pelo maior resto (`backend/shared/src/money.ts:170-194`). Não existe
escala de alíquota (ADR-0001 L-07, `docs/adr/ADR-0001-dinheiro.md:129`).

A Reforma Tributária faz o regime atual (ICMS, ISS, PIS, COFINS, IPI) e o novo (CBS, IBS, IS) conviverem por anos, cada
um com a sua vigência. Uma nota de 31/12 às 23h30 pode cair em outro ano se o sistema olhar o relógio errado. E uma
regra corrigida hoje não pode mudar o imposto de uma nota emitida ontem. Por isso o motor precisa de **dois eixos de
tempo** e de regras que **nunca são editadas**.

## 2. Decisões

Cada item traz **decisão**, **motivo** e **como testar**.

### 2.1 Dois eixos de tempo: vigência × conhecimento

- **Decisão.**
  - **Vigência** (quando a regra vale no mundo): `valid_from date` **inclusivo** e `valid_to date NULL` **exclusivo**,
    em data de negócio (`AAAA-MM-DD`, ADR-0002 §2.1). `valid_to` nulo = sem fim conhecido.
  - **Conhecimento** (quando o DZ23 soube da regra): `recorded_at timestamptz` (preenchido pelo banco na inserção,
    nunca pelo chamador) e `superseded_at timestamptz NULL` (preenchido uma única vez, quando uma versão nova a
    substitui).
  - **Consulta** = `(factDate, knownAt)`. Uma regra serve se
    `valid_from <= factDate AND (valid_to IS NULL OR factDate < valid_to)` **e**
    `recorded_at <= knownAt AND (superseded_at IS NULL OR knownAt < superseded_at)`.
  - `knownAt` padrão = instante do cálculo dado pelo **relógio injetado** (nunca `new Date()` dentro do motor), e fica
    gravado no snapshot (§2.6). `knownAt` maior que o relógio injetado é recusado (`422 TAX_KNOWN_AT_IN_FUTURE`): não
    se consulta o futuro do conhecimento.
  - **Data do fato gerador por modelo** (`fiscalFactDate`, A6), sempre no fuso do **estabelecimento** (ADR-0005; até a
    A3 entregar, o fuso da empresa, `public.companies.timezone`, ADR-0002 §2.3):
    - NF-e / NFC-e: data de negócio de `exitAt ?? issuedAt` (saída; sem saída informada, a emissão).
    - NFS-e: a **competência informada** (`serviceCompetenceDate`, data da prestação). Nunca o dia do servidor. Se a
      origem não informar, a prévia preenche com a data de negócio da emissão e a pessoa confirma; o motor recebe a
      competência já informada e recusa a ausência (`FISCAL_COMPETENCE_REQUIRED`).
    - Qual evento é o fato gerador de cada tributo (saída, fornecimento, prestação, pagamento) é matéria de lei:
      **a confirmar na fonte oficial (K1)** — pistas: LC 87/1996 (ICMS), LC 116/2003 (ISS) e LC 214/2025 (IBS/CBS),
      artigos não conferidos. Se a K1 mostrar que algum tributo usa outro evento, `fiscalFactDate` ganha o caso e
      esta ADR é atualizada; o contrato `(factDate, knownAt)` não muda.
  - A conversão instante → dia usa a função única do DZ23, `businessDateOf(instante, fuso)`
    (`backend/shared/src/business-date.ts:85-87`). `businessToday` (`business-date.ts:90-92`) tem `new Date()` como
    padrão de parâmetro: no motor ela só pode ser chamada **com** o relógio injetado.
- **Motivo.** GOAL §10 proíbe `now()` no cálculo. O ano-novo no Acre (UTC−5) acontece cinco horas depois do ano-novo em
  UTC; o servidor roda em UTC. Separar vigência de conhecimento é o que permite corrigir uma regra sem mudar nota
  antiga (Plano §18.12: "separar data de publicação, vigência e data de conhecimento/correção").
- **Exemplo (SINTÉTICO): nota de 31/12/2026 às 23h30 em `America/Rio_Branco`.**

  | Item | Valor |
  |---|---|
  | Saída registrada | `2027-01-01T04:30:00Z` (UTC) |
  | Estabelecimento em `America/Rio_Branco` (UTC−5) | `factDate = '2026-12-31'` |
  | O mesmo instante num estabelecimento em `America/Sao_Paulo` (UTC−3) | `factDate = '2027-01-01'` |
  | O "hoje" do servidor em UTC | `2027-01-01` — **errado** para o Acre |
  | Regra SINTÉTICA A (`valid_from 2026-01-01`, `valid_to 2027-01-01`) × regra SINTÉTICA B (`valid_from 2027-01-01`) | Acre usa **A**; São Paulo usa **B** |

- **Exemplo (SINTÉTICO): correção de regra sem mudar nota antiga.**

  | Instante | Fato |
  |---|---|
  | `2026-12-01T12:00Z` | grava regra SINTÉTICA "ICMS interno da UF XX", v1, 170000 ppm (17 %), vigência desde 2026-01-01 |
  | `2026-12-10T15:00Z` | nota calculada com `knownAt = 2026-12-10T15:00Z`, base 66.670 centavos → `taxOf(66670, 170000)` = 11.333,9 → **11.334** (R$ 113,34) |
  | `2026-12-15T12:00Z` | o contador corrige para 180000 ppm (18 %): grava v2; v1 recebe `superseded_at = 2026-12-15T12:00Z` |
  | recálculo da nota com o `knownAt` dela (`2026-12-10T15:00Z`) | enxerga só v1 → **11.334** (o mesmo valor) |
  | cálculo novo com `knownAt = 2026-12-16T09:00Z` | enxerga só v2 → `taxOf(66670, 180000)` = 12.000,6 → **12.001** (R$ 120,01) |

- **Como testar.** A6: `fiscalFactDate({ kind: 'nfe', issuedAt: new Date('2027-01-01T04:30:00Z'), timeZone:
  'America/Rio_Branco' })` → `'2026-12-31'` e com `America/Sao_Paulo` → `'2027-01-01'`; NFS-e com competência
  `2026-12-20` emitida em `2027-01-05` → `'2026-12-20'` (`backend/tests/fiscal-dates.test.ts`). C1:
  `it('resolve pela vigência da data do fato')`, `it('knownAt antes da correção devolve a versão antiga')`
  (`backend/tests/tax-rule-resolver.test.ts`). C4: `it('fato gerador em 31/12/2026 23:30 no fuso do estabelecimento usa
  a regra de 2026')`. Estático: `backend/tests/f4-sem-relogio-no-motor.test.ts` (A6) recusa `new Date(`,
  `Date.now(`, `now()` e `CURRENT_DATE` em `backend/api/src/fiscal/{tax-rules,tax-engine,profile}` fora do relógio
  injetado. Teste a acrescentar na C1: `knownAt` no futuro → `TAX_KNOWN_AT_IN_FUTURE`.

### 2.2 Regra versionada (nunca editada)

- **Decisão.** Toda regra tributária tem:
  - **Conteúdo:** `taxKind` (`icms`, `icms_st`, `icms_difal`, `fcp`, `ipi`, `pis`, `cofins`, `iss`, `irrf`, `csll`,
    `inss`, `pis_retido`, `cofins_retido`, `cbs`, `ibs_uf`, `ibs_mun`, `is` — lista da C1); escopo
    `nacional | uf | municipio | empresa | estabelecimento`; critérios de aplicação (`match`: prefixo de NCM, CEST,
    NBS, item da LC 116, cClassTrib, CFOP, regra de operação, regime, UF de origem e destino, contribuinte do ICMS,
    consumidor final, modelo); resultado (`ratePpm` ou fórmula nomeada, `baseReductionPpm`, `mvaPpm`, CST, CSOSN,
    CST de IBS/CBS); `version` (inteiro crescente por regra lógica).
  - **Fonte:** `act` (ato), `url`, `article` (artigo/anexo), `publishedOn`, `capturedOn`, `documentSha256` (hash do
    arquivo oficial guardado pela K1 em `referencia/tabelas-fiscais/originais/`).
  - **Estado:** `oficial` (ato oficial com `act`, `url` e `documentSha256` — `CHECK` no banco) |
    `configurada_empresa` (cadastrada pela empresa/contador, exige `created_by`) | `pendente_fonte` (sabemos que a regra
    existe, mas não há ato publicado ou capturado).
  - `validatedBy` (nulo até o contador validar) e `scenarios` (cenários cobertos, ids da C5).
  - **Correção = versão nova.** A versão anterior recebe `superseded_at` (uma única vez, por gatilho) e o conteúdo dela
    **nunca** recebe `UPDATE`. Apagar regra é proibido; "desligar" é gravar versão nova com `valid_to`.
  - Onde mora: `public.fiscal_tax_rules` (catálogo nacional, UF e município, sem inquilino, escrito só pelo migrador,
    no padrão de `fiscal_reference_codes`, migração `20261202000300`) e `public.fiscal_company_tax_rules` (empresa e
    estabelecimento, com RLS, escrita pela API com `fiscal_setup.edit`). Migração da C1:
    `20261210000400_f4_regras_e_calculos.sql`.
- **Motivo.** Plano §18.12 exige "versão, vigência, fonte oficial, data de captura, hash do documento, cenários cobertos
  e responsável pela validação". Regra editada no lugar apagaria a prova do que valia quando a nota saiu.
- **Como testar.** C1, integração (`backend/tests/f4-regras-e-calculos.integration.test.ts`): `UPDATE` de conteúdo da
  regra recusado; `superseded_at` preenchido duas vezes recusado; `dz23_app` não escreve em `fiscal_tax_rules`;
  empresa B não lê regra da A. Estático (`f4-regras-e-calculos-migration.test.ts`): o `CHECK` de `oficial` exige
  `act`, `url` e `document_sha256`. Unidade: `it('loader recusa regra oficial com hash diferente do arquivo')`
  (`backend/tests/tax-rule-loader.test.ts`).

### 2.3 Especificidade e conflito

- **Decisão.**
  1. Uma regra só se aplica se **todos** os critérios dela baterem com o item (critério ausente = vale para qualquer
     valor).
  2. Entre as aplicáveis, vence o **escopo** mais específico: estabelecimento (5) > empresa (4) > município (3) > UF (2)
     > nacional (1).
  3. No mesmo escopo, vence o maior **vetor de especificidade**, comparado posição a posição nesta ordem fixa:
     cClassTrib exato; regra de operação; CFOP; comprimento do prefixo de NCM (0 a 8 — NCM de 8 dígitos vence
     prefixo); CEST; NBS; item da LC 116; UF de destino; UF de origem; contribuinte do ICMS; consumidor final; regime;
     modelo. Regra com cClassTrib exato vence regra sem cClassTrib (que decide só por CST).
  4. **Empate** (mesmo escopo e mesmo vetor) com vigência **e** conhecimento sobrepostos é **proibido no banco**: a
     extensão `btree_gist` já está no baseline (`backend/api/src/database/migration/scripts/20261128100000_baseline_dz23_v1.sql:80`),
     então a C1 usa `EXCLUDE USING gist (chave_do_escopo WITH =, tax_kind WITH =, chave_canonica_do_match WITH =,
     daterange(valid_from, valid_to, '[)') WITH &&, tstzrange(recorded_at, superseded_at, '[)') WITH &&)`. A
     `chave_canonica_do_match` é o texto canônico (chaves ordenadas) dos critérios; mesmo vetor e critérios que batem no
     mesmo item implicam a mesma chave.
  5. No motor, por defesa em profundidade, duas candidatas com o mesmo escopo e o mesmo vetor →
     `TAX_RULE_AMBIGUOUS` (recusa, com os ids das duas). O motor **nunca** escolhe calado.
  6. A regra escolhida (id e versão) vai para o snapshot e para a prévia, para o contador ver qual regra decidiu.
- **Motivo.** Empate resolvido por ordem de leitura do banco daria imposto diferente entre duas execuções. A ordem
  fixa de critérios é determinística e detectável na gravação.
- **Como testar.** C1: `it('estabelecimento vence empresa que vence UF')`, `it('NCM de 8 dígitos vence prefixo')`;
  integração: sobreposição recusada pela exclusão; unidade do resolvedor com duas regras empatadas montadas em memória
  → `TAX_RULE_AMBIGUOUS`. Teste a acrescentar na C1: correção (v1 `superseded_at = T`, v2 `recorded_at = T`) não
  esbarra na exclusão (intervalos `[T1,T)` e `[T,∞)` não se sobrepõem).
- **Custo se errado.** A ordem dos critérios é decisão em autonomia: se o contador esperar que NCM vença CFOP, a regra
  errada ganha. Mitigação: a prévia mostra a regra usada; trocar a ordem muda só o resolvedor e o vetor da exclusão
  (migração nova), sem perder histórico.

### 2.4 Escala

- **Decisão.**

  | Grandeza | Escala | Tipo no banco | Tipo no TS | Exemplo |
  |---|---|---|---|---|
  | Alíquota e percentual de redução de base | **partes por milhão (ppm)**, inteiro: 1 % = 10.000 ppm; 0,0001 % = 1 ppm | `integer` com `CHECK` 0..1.000.000 | `*Ppm`, `assertRatePpm` (A6) | 18 % = `180000`; 33,33 % = `333300` |
  | MVA (ST) | ppm, inteiro até 10.000.000 (1.000 %) | `integer` com `CHECK` 0..10.000.000 | `assertMvaPpm` (A6) | 40 % = `400000` |
  | Base, imposto, frete, desconto, total | centavo, inteiro | `bigint` `*_cents` com `CHECK` de faixa | `*Cents`, `assertSafeCents` (`money.ts:217-220`) | R$ 1.000,00 = `100000` |
  | Quantidade | texto decimal com até 4 casas (F2) | `numeric(14,4)` | `string`, `multiplyQuantity` (`money.ts:121-129`) | `"2.5000"` |
  | Preço unitário | centavo | `bigint` | `*Cents` | R$ 12,50 = `1250` |

  - A conta é sempre em `BigInt` por dentro e volta a `number` só se couber no inteiro seguro (mesmo padrão de
    `money.ts`). `base × ppm` pode passar de 2⁵³; por isso a multiplicação é em `BigInt` antes de dividir.
  - **Decimal só na fronteira do provedor:** `ppmToPercentString` e `centsToDecimalString` (A6) no adaptador; na volta,
    `percentToPpm` e `decimalStringToCents` **recusam** casas a mais (nunca arredondam calados).
  - **Limitação registrada:** preço unitário com mais de 2 casas (ex.: R$ 0,0125 por unidade) não é representável e
    fica para a F5, junto com o custo médio (ADR-0001 L-07, parte de custo). Até lá a nota sai com preço unitário em
    centavos.
  - **Divergência consciente da sugestão da ADR-0001 L-07.** A L-07 sugeria `numeric(p,s)` + texto decimal no TS. Esta
    ADR escolhe **inteiro em ppm**: é exato, compara por `=`, cabe num `CHECK` simples, segue o padrão já usado para
    percentuais (pontos-base, `money.ts:132-136`) e dispensa um segundo tipo decimal no TS.
- **Motivo.** O plano da F4 (decisão 3) e a leitura de que os leiautes oficiais trazem o percentual com até 4 casas
  decimais. **A quantidade exata de casas de cada campo de alíquota (NF-e/NFC-e, NFS-e nacional e municipal,
  grupos de IBS/CBS) é a confirmar na fonte oficial (K1)** (MOC da NF-e e NT de IBS/CBS; leiaute da NFS-e nacional).
- **Risco.** Se algum ato publicar alíquota ou redução com mais de 4 casas no percentual (ou uma fração como 1/3 que
  não seja exata em 4 casas), `percentToPpm` recusa a regra. A saída seria uma ADR nova (escala maior) — nunca
  arredondar a alíquota calado.
- **Como testar.** A6 (`backend/tests/fiscal-math.test.ts`): `percentToPpm('0,9')` → `9000`; `percentToPpm('18.00001')`
  lança; `ppmToPercentString(16500)` → `"1.6500"`; `decimalStringToCents('10.005')` lança; `assertRatePpm(1_000_001)` e
  `assertMvaPpm(10_000_001)` lançam `FISCAL_RATE_INVALID`. Estático na C1: colunas `*_ppm` são `integer` com `CHECK`
  de faixa. L1: nenhum `z.number()` sem `.int()` para valor ou alíquota fiscal (corrige `public-fiscal-focus.ts:65-72`).

### 2.5 Arredondamento

- **Decisão.**
  - Regra única: **ABNT NBR 5891** (empate exato → par), pela função que já existe:
    `divideRoundHalfEven` (`backend/shared/src/rounding.ts:28-36`). Nada de outra regra no fiscal.
  - **Imposto** = `taxOf(baseCents, ratePpm)` = `divideRoundHalfEven(base × ppm, 1.000.000)`.
  - **Redução de base** = `reduceBase(base, reductionPpm)` = `base − taxOf(base, reductionPpm)`.
  - **Base com MVA** (ST) = `divideRoundHalfEven(base × (1.000.000 + mvaPpm), 1.000.000)`.
  - **Imposto "por dentro"** (quando a regra mandar) = `grossUpBase(net, ratePpm)` =
    `divideRoundHalfEven(net × 1.000.000, 1.000.000 − ratePpm)`. Quais tributos e operações usam "por dentro" vem da
    regra e do ato (**a confirmar na fonte oficial (K1)**), nunca do código.
  - **Valor do item** = `multiplyQuantity(unitCents, quantity)` (`money.ts:121-129`, já NBR 5891).
  - **Ordem por item:** valor do item → desconto do item → rateio do cabeçalho → base de cada tributo (componentes
    que entram na base vêm da regra e do ato) → redução → imposto. **Arredondamento por imposto e por item.**
  - **Total do documento = soma dos itens**, imposto a imposto. Nunca se calcula o imposto sobre o total. (Que o
    leiaute recusa total diferente da soma dos itens é leitura do plano: **a confirmar na fonte oficial (K1)**, regras
    de validação do MOC/NT.)
  - **Rateio** de frete, seguro, outras despesas e desconto do cabeçalho nos itens: `allocateProportionally`
    (`money.ts:170-194`), maior resto, peso = valor do item depois do desconto do item; empate de restos → menor índice.
    Rateio **não arredonda**: aloca o resíduo de centavos, e a soma é sempre exata (ADR-0001 §2.4).
  - Versão da regra no snapshot e no `AccountingEvent`: `roundingRule = 'nbr5891-half-even-v1'`
    (`MONEY_ROUNDING_RULE_VERSION`, `rounding.ts:15`; no evento, `ruleVersion.money`,
    `backend/api/src/accounting-events/accounting-event.ts:37`). Regra desconhecida falha (`divideByRule`,
    `rounding.ts:52-56`).
- **Motivo.** ADR-0001 §2.3 e §7.1 já adotaram a NBR 5891 para todo dinheiro do DZ23; o fiscal não cria exceção. O
  risco do texto oficial da norma não lido continua o mesmo (PEND-12).
- **Exemplos (SINTÉTICOS — alíquotas de configuração de teste, não lei).**

  | Caso | Conta | Resultado |
  |---|---|---|
  | Item com base R$ 1.000,00, ICMS SINTÉTICO 18 % com redução SINTÉTICA de 33,33 % | redução: `taxOf(100000, 333300)` = 33.330 (exato) → base `100000 − 33330` = **66.670**; ICMS: `taxOf(66670, 180000)` = 12.000,6 → **12.001** (não é empate: 0,6 sobe) | base **R$ 666,70**, ICMS **R$ 120,01** |
  | Empate NBR 5891: base R$ 12,50, alíquota SINTÉTICA 5 % (50.000 ppm) | `1250 × 50000 / 1000000` = 62,5 → par | **62** centavos (o "meio para cima" daria 63) |
  | Empate NBR 5891: base R$ 13,50, mesma alíquota | 67,5 → par | **68** centavos |
  | Total = soma dos itens: 2 itens de base R$ 12,50 a 5 % SINTÉTICO | 62 + 62 | total **R$ 1,24** (calcular sobre o total, R$ 25,00 × 5 %, daria R$ 1,25 — proibido) |
  | Frete SINTÉTICO de R$ 10,00 em 3 itens de mesmo valor | `allocateProportionally(1000, [p, p, p])` | **334 / 333 / 333** (soma 1.000) |

- **Como testar.** A6: `taxOf(100000, 180000)` → `18000`; `taxOf(1250, 50000)` → `62`; `taxOf(1350, 50000)` → `68`;
  `reduceBase(100000, 333300)` → `66670`. C3: `it('ICMS 18 % com redução de 33,33 % em base de R$ 1.000,00 → base
  666,70 e ICMS 120,01')`, `it('frete rateado nos itens sem perder centavo')` (`backend/tests/tax-engine-icms.test.ts`,
  `tax-engine-totals.test.ts`). Gatilho da C1 em `fiscal_tax_calculations`: total gravado = soma dos itens. Regressão:
  `backend/tests/rounding-nbr5891.test.ts` e `money*.test.ts` continuam PASS.

### 2.6 Snapshot do cálculo

- **Decisão.**
  - Todo cálculo usado numa prévia confirmada ou numa nota grava uma linha em `public.fiscal_tax_calculations`
    (**só inserção**, RLS por empresa, gatilho que recusa `UPDATE`/`DELETE`/`TRUNCATE`), com: `input_sha256` (SHA-256 do
    JSON canônico do insumo), `fact_date`, `known_at`, ids **e versões** das regras usadas, resultado por item e por
    imposto (base, ppm, valor, CST, regra), totais, `engine_version = 'fiscal-engine:v1'` e
    `rounding_rule = 'nbr5891-half-even-v1'`.
  - Id determinístico: `deterministicUuid('dz23:fiscal-calc:v1', [empresa, inputSha256, knownAt])` — o mesmo insumo com
    o mesmo `knownAt` é **replay** (devolve a linha existente, sem gravar outra).
  - A nota **referencia** o snapshot. Reemitir depois de rejeição **recalcula** (snapshot novo, com `knownAt` novo) e a
    prévia mostra a diferença em relação ao snapshot anterior (por imposto e por item), para confirmação vinculada ao
    `previewHash` (Plano §18.16).
  - Recalcular com o `knownAt` antigo devolve exatamente o mesmo valor **dentro da mesma `engine_version`**. Mudança de
    código que altera resultado exige `engine_version` nova (`fiscal-engine:v2`) e teste de ouro que lista os cenários
    que mudaram; a nota emitida nunca é recalculada para o documento (o snapshot é a prova).
- **Motivo.** O provedor só transmite (decisão 1 do plano); a prova do imposto é do DZ23. O replay idempotente evita
  snapshot duplicado em clique duplo.
- **Como testar.** C1: `it('snapshot repetido com o mesmo insumo e knownAt é replay')`; integração: `UPDATE` em
  `fiscal_tax_calculations` recusado, empresa B não lê cálculo da A. Teste de ouro na C5: os cenários de tabela gravam o
  resultado esperado e um recálculo com o `knownAt` do cenário bate ao centavo.

### 2.7 Fonte oficial e lacuna

- **Decisão.**
  - **Tabela nacional embarcada** (regra `oficial`, só com ato nacional único e só depois de a K1 marcar `PUBLICADO`
    com URL, data e hash) × **configuração da empresa** (regra `configurada_empresa`, validada pelo contador, como as
    "regras fiscais" da Conta Azul). Decisão 2 do plano da F4:

    | O quê | Onde | Ato (todos **a confirmar na fonte oficial (K1)**; os citados são pistas) |
    |---|---|---|
    | Alíquotas interestaduais de ICMS | nacional embarcada | resoluções do Senado Federal (pista: Res. SF 22/1989 e 13/2012) |
    | PIS/COFINS por regime (cumulativo, não cumulativo) | nacional embarcada | leis federais (pistas: Lei 9.718/1998, Lei 10.637/2002, Lei 10.833/2003) |
    | Retenções federais na NFS-e (IRRF, PIS/COFINS/CSLL, INSS), limites e dispensas | nacional embarcada | leis e INs da RFB (pistas: Lei 10.833/2003; Lei 8.212/1991; regulamento do IR) |
    | IPI por NCM | nacional embarcada (tabela B5) | decreto da TIPI vigente |
    | CBS, IBS, IS (alíquotas, reduções por cClassTrib, ano-teste, cronograma) | nacional embarcada | LC 214/2025 e atos regulamentares (artigos a confirmar; alíquotas de 2027 em diante só com ato publicado) |
    | Códigos (NCM, CEST, NBS, cClassTrib, CFOP, CST/CSOSN, IBGE, LC 116) | tabelas de referência (B1–B5), não regras | atos e tabelas oficiais da K1 |
    | Alíquota interna de ICMS por UF, MVA/ST, FCP, benefício (cBenef) | **configuração da empresa** | legislação de cada UF (não embarcada) |
    | Alíquota de ISS | **configuração da empresa** (por município) | lei municipal (não embarcada) |
    | Regime tributário da empresa e do estabelecimento | perfil fiscal versionado (C2) | — |

  - **`pendente_fonte`:** a regra existe no catálogo para dizer o que falta, mas o cálculo **recusa** com
    `422 TAX_RULE_PENDING_OFFICIAL_SOURCE` e a lista do que falta (imposto, critério, ato esperado). Configurações
    fiscais mostra o aviso. Ao sair o ato, basta carregar a regra (sem deploy de código).
    **Correção (R27-K1, 22/12/2026):** isso vale para o **cálculo**. Para a CBS e o IBS cobrados por fora, carregar a regra
    **não basta para vender**: o total da nota, o valor cobrado, a conferência e a devolução mudam junto. Quem libera é a
    trava por contribuinte e modelo, não a carga da regra (ADR-0012, §2.1).
  - Sem regra nenhuma: `TAX_RULE_NOT_FOUND` com o imposto e os critérios ("cadastre a alíquota interna de ICMS da UF XX").
  - **Fonte secundária proibida:** blog, notícia, consultoria, resposta de IA e repositório de terceiros servem só de
    pista para achar o ato oficial. O loader recusa regra `oficial` sem `documentSha256` igual ao do arquivo guardado
    pela K1; a C4 recusa regra de IBS/CBS/IS com `url` fora da lista de domínios oficiais da K1.
  - Alíquota de UF usada em teste é sempre "configuração SINTÉTICA da empresa de teste", com `SINTETICO` no nome e no
    conteúdo — nunca apresentada como lei.
- **Motivo.** Plano §18.12 e §18.14 ("não antecipar alíquotas, cronogramas ou regras por inferência"); risco 2 do plano
  da F4 (imposto errado ou regra inventada). ICMS interno, ST e ISS mudam por UF e município com frequência; embarcar
  sem fonte por UF seria imposto inventado.
- **Como testar.** C1: `it('regra pendente_fonte recusa com TAX_RULE_PENDING_OFFICIAL_SOURCE e diz o que falta')`,
  `it('sem regra → TAX_RULE_NOT_FOUND com o imposto e os critérios')`, `it('loader recusa regra oficial com hash
  diferente do arquivo')`. C3: `it('sem regra de alíquota interna → erro diz qual regra cadastrar')`. C4:
  `it('regra com url fora da lista oficial é recusada')`, `backend/tests/f4-regras-reforma-fontes.test.ts`.
- **Custo se errado.** O contador cadastra regras que o DZ23 poderia trazer prontas. Nunca imposto inventado.

### 2.8 Transição 2026–2033

- **Decisão.** O motor carrega **ao mesmo tempo** o regime atual (ICMS, ISS, PIS, COFINS, IPI) e o novo (CBS, IBS, IS),
  cada um como regras com a sua vigência. Não existe `se ano >= 2027` no código: quem decide o que vale numa data é a
  vigência da regra. Linha de imposto "só destaque" (ano-teste) sai com `informative = true` porque a **regra** diz,
  não o código. O que é destaque, o que é cobrança e o que é compensação em cada ano sai do texto da LC 214/2025 e dos
  atos citados pela K1 (**artigos a confirmar na fonte oficial (K1)**). Ano sem ato publicado → regras
  `pendente_fonte` → emissão com fato gerador nesse período recusa com a mensagem "A alíquota oficial ainda não foi
  publicada; o contador pode cadastrar a regra quando o ato sair".
- **Motivo.** GOAL §10 ("transição segura 2026–2033"). `if` de ano no código vira dívida a cada ato novo e quebra o
  replay bi-temporal.
- **Como testar.** C4: `it('fato gerador em 2027 sem ato publicado recusa com pendente_fonte')`, `it('2026: destaca CBS
  e IBS do ano-teste com as alíquotas do artigo citado')` (valores lidos da regra carregada, nunca escritos à mão no
  teste). Estático a acrescentar ao `f4-sem-relogio-no-motor.test.ts` (A6/C1): recusar `getFullYear`, `getUTCFullYear`
  e literais de ano (`/\b20[2-3]\d\b/`) em `backend/api/src/fiscal/tax-engine/`, fora de comentário.

### 2.9 Alternativas rejeitadas

| Alternativa | Por que não |
|---|---|
| Delegar o cálculo ao provedor (Focus calcula) | Plano §4.1 item 6: o backend é a autoridade. Sem cálculo próprio, trocar de provedor fica impossível e não há prova (snapshot) do imposto. |
| Alíquota em `numeric` sem escala fixa (ou `float`) | `float` é proibido (GOAL §5.11). `numeric` sem escala aceita qualquer precisão, comparação e `CHECK` ficam frouxos e o TS precisaria de um tipo decimal novo. Ppm inteiro é exato e segue o padrão dos pontos-base. |
| Regras em JSON livre no perfil da empresa | Sem vigência, sem versão, sem fonte e sem exclusão de conflito no banco; editar o JSON apagaria o histórico. |
| `now()` (ou "hoje" do servidor) como padrão da data do fato | Erra a virada de ano fora de UTC, muda nota antiga quando a regra é corrigida e torna o replay impossível. |
| Arredondar o imposto sobre o total do documento | O total deixa de ser a soma dos itens (exemplo da §2.5: R$ 1,25 × R$ 1,24). |
| Escolher calado entre regras empatadas | Imposto diferente entre execuções. Recusa com `TAX_RULE_AMBIGUOUS`. |

## 3. Consequências

- O motor (`backend/api/src/fiscal/tax-engine/`) é **puro**: recebe insumo, resolvedor e relógio por parâmetro; não lê
  banco nem relógio. O resolvedor (`tax-rules/`) lê as regras pelo par `(factDate, knownAt)`.
- O `AccountingEvent` fiscal (H3) leva `ruleVersion.money = 'nbr5891-half-even-v1'` e o `calculationId` do snapshot em
  `refs`.
- Nenhuma nota antiga muda por correção de regra. Uma correção que deveria valer para notas já emitidas é tratada por
  evento fiscal (complementar, devolução, carta de correção), nunca por recálculo silencioso.
- A tela mostra qual regra decidiu cada imposto (id, versão, fonte e quem validou).

## 4. Pontos a confirmar na fonte oficial (K1)

| # | Ponto | Usado em |
|---|---|---|
| K1-A2-01 | Evento que é fato gerador de cada tributo (ICMS: saída; ISS: prestação; IBS/CBS: fornecimento/pagamento?) | §2.1, `fiscalFactDate` |
| K1-A2-02 | Casas decimais dos campos de alíquota e de redução em cada leiaute (NF-e/NFC-e MOC; NT de IBS/CBS/IS; NFS-e nacional) | §2.4 |
| K1-A2-03 | Regra de validação "total = soma dos itens" e tolerâncias de arredondamento do leiaute | §2.5 |
| K1-A2-04 | Quais tributos e operações calculam "por dentro" e o que entra na base (frete, seguro, outras, IPI, desconto) | §2.5 |
| K1-A2-05 | Atos e artigos das tabelas nacionais embarcadas (interestaduais, PIS/COFINS, retenções, TIPI) | §2.7 |
| K1-A2-06 | LC 214/2025 e atos: alíquotas do ano-teste, o que é destaque/cobrança/compensação, alíquotas de 2027 em diante | §2.7, §2.8 |
| K1-A2-07 | DIFAL: fórmula e base única ou dupla (pista: LC 190/2022) | C3; sem ato → `pendente_fonte` |

## 5. Testes que provam esta ADR (a criar nas tarefas indicadas)

A6: `backend/tests/{fiscal-math,fiscal-dates,f4-sem-relogio-no-motor}.test.ts`. C1:
`backend/tests/{tax-rule-resolver,tax-rule-loader,f4-regras-e-calculos-migration}.test.ts` e
`f4-regras-e-calculos.integration.test.ts`. C3: `backend/tests/tax-engine-*.test.ts` (cobertura de ramos ≥ 95 % em
`tax-engine/`). C4: `backend/tests/{tax-engine-ibs-cbs,tax-engine-is,f4-regras-reforma-fontes}.test.ts`. C5: cenários de
tabela. Regressão obrigatória: `backend/tests/rounding-nbr5891.test.ts`, `money.test.ts`, `money-f3.test.ts`.
