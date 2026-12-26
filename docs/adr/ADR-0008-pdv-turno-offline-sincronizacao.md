# ADR-0008 — PDV: terminal, turno, centavos, offline e sincronização

- **Status:** aceito (decisão do coordenador R-J3-01, 21/12/2026; proposta em F5-A3, 13/12/2026). Implementação nas tarefas D1 (migração, terminais, centavos), D2 (turno e
  fechamento), D3 (venda v2), D4 (TEF), D6 (venda offline), D7 (telas) e L1 (corte do legado).
- **Base:** branch `dz23/f5-compras-estoque-pdv-os`, HEAD `218b3349`. Citações `arquivo:linha` conferidas nesse SHA.
- **Normas de referência:** Plano Mestre V3.1 §18.18 (PWA, offline e PDV), §18.10 (idempotência e concorrência),
  §18.16 (confirmação vinculada), §18.17 (modos degradados), §4.1 item 14 (nada de last-write-wins em saldo ou estoque);
  GOAL V3.2 §11 (F5: PDV, offline no escopo F5, "sem duplicidade offline"); plano da F5 (decisões 9, 10, 11 e 12, risco
  3 e risco 4, tarefas D1 a D7); ADR-0001 (dinheiro), ADR-0002 (datas), ADR-0003 (`AccountingEvent`), ADR-0005
  (estabelecimento), ADR-0007 (estoque e custo: razão único, ordem fixa de travas T1…T7 da
  §2.9, "preparar fora, conferir dentro", nunca negativo da §2.11).
- **Requisitos:** REQ-F5-115, REQ-F5-062, REQ-F5-063, REQ-F5-064, REQ-F5-065 (e, por consequência, as decisões que a
  D1, a D2 e a D3 implementam: REQ-F5-050 a 054, 056, 057, 112).

> Esta ADR **decide**. Onde depende da dona ou do contador, a decisão vale como proposta já implementável e a pendência
> (PEND-81, 82, 83) diz o que muda se a resposta for outra. Regra legal sem ato e artigo conferidos fica "a confirmar na
> fonte oficial (K1)".

## 1. Contexto: o PDV de hoje

O que existe, lido no HEAD `218b3349`:

| # | Hoje | Onde | Efeito |
|---|---|---|---|
| H1 | Dinheiro em **reais** como `number` com `toFixed(2)`: diferença do fechamento, esperado do caixa, total em dinheiro | `backend/api/src/pos/pos.repository.ts:120`, `:949-954`, `:970-972`; `pos.domain.ts:28`; colunas `numeric(12,2)` (baseline `:2905`, `:2925-2928`, `:2969`, `:3008-3010`, `:3026`, `:3045-3047`) | Soma em ponto flutuante; viola a ADR-0001 |
| H2 | **Reabrir apaga o fechamento**: `expected_amount`, `informed_amount`, `difference` e `closed_at` voltam a `NULL` | `pos.repository.ts:161-166`; o mesmo no navegador, `src/stores/posStore.ts:151-165` | Some a prova do que foi contado; ninguém sabe que houve fechamento |
| H3 | Reabrir exige só `pos.edit`, a mesma permissão de fechar | `backend/api/src/access-control/route-access-inventory.ts:146-147` | Quem fecha reabre sozinho, sem aprovação nem motivo |
| H4 | **Fechamento sem trava**: lê vendas e movimentos e grava o resultado sem `FOR UPDATE` no turno | `pos.repository.ts:101-141` | Venda gravada durante o fechamento entra num turno já fechado e fica fora do esperado |
| H5 | Fechamento **só do dinheiro**; cartão, Pix e as demais formas não são conferidas | `pos.domain.ts:7-29` | Diferença de cartão/Pix passa sem ninguém ver |
| H6 | **Troco não existe**: o servidor aceita pagamento maior que o total e grava o valor entregue; o esperado soma o entregue | `backend/api/src/routes/pos/pos.schemas.ts:104` (só recusa pago < total), `pos.domain.ts:16-19` | Esperado do dinheiro inflado pelo troco devolvido |
| H7 | "Caixa" é a sessão; não há terminal. Um caixa aberto por **unidade** (ou por empresa sem unidade) | índices `uq_pos_cash_registers_one_open_per_unit` e `uq_pos_cash_registers_one_open_per_company_legacy` (baseline `:5262-5266`) | Duas frentes de caixa na mesma loja não abrem ao mesmo tempo |
| H8 | Cancelar venda grava o estorno do dinheiro no turno **original** da venda, mesmo fechado | `pos.repository.ts:414-427` | Movimento novo em turno fechado |
| H9 | Idempotência da venda **sem fingerprint**: a mesma chave devolve a venda antiga para qualquer corpo | `pos.repository.ts:198-199`, `:223-226` | Corpo diferente com chave reaproveitada vira "sucesso" silencioso |
| H10 | Sangria e suprimento **sem idempotência no servidor** (o navegador desliga o reenvio para não lançar em dobro) | `src/services/pos.service.ts:147-152` | Clique duplo ou timeout pode lançar duas vezes |
| H11 | Lista de vendas sem desempate (`ORDER BY created_at DESC`) | `pos.repository.ts:190` | Ordem instável |
| H12 | Mensagens em inglês | `pos.repository.ts:78-226` | Fora do padrão (REQ-F5-105) |
| H13 | Venda do PDV "não tem dono": quem só vê os seus não vê nenhuma | `backend/api/src/routes/pos/pos.handlers.ts:111-112` | "Só os seus" do operador não existe |

O **offline** de hoje (`src/services/pos.service.ts:35-205`, `src/stores/posStore.ts`):

| # | Hoje | Onde | Efeito |
|---|---|---|---|
| O1 | Modo offline é um **interruptor manual** guardado no zustand | `pos.service.ts:35-37`, `:95-102`; `PosPage.tsx:431` | Queda de rede real não é detectada; a venda falha em vez de ir para a fila |
| O2 | A fila é o próprio array `sales` do zustand, persistido no `localStorage` por inquilino | `posStore.ts:178-192`, `:215`; `src/lib/tenantStorage.ts:128-146` | Sem id de aparelho; limite e atomicidade do `localStorage`; some com "limpar dados" |
| O3 | A venda offline grava só o id do turno **local** e o relógio do aparelho; a sincronização **não manda nem um nem outro** | `posStore.ts:182-189`; `pos.service.ts:188-197` | O servidor grava a venda no turno aberto **agora** (`pos.repository.ts:201`), não no turno em que foi feita |
| O4 | Sincronização para no **primeiro erro** (laço sem `try/catch`) | `pos.service.ts:187-202` | Uma venda sem saldo trava todas as seguintes |
| O5 | Chave da venda offline `pos-offline:<id local>` sem fingerprint | `pos.service.ts:197` | Ver H9 |
| O6 | O servidor não sabe que há vendas na fila do aparelho; o fechamento online só é bloqueado com o interruptor ligado | `PosPage.tsx:407`, `:440`; `pos.service.ts:238` (`pendingSync: 0` fixo) | **Fechamento silencioso** com vendas ainda no aparelho (Plano §18.18 proíbe) |
| O7 | Abrir/fechar/reabrir, sangria, suprimento e cancelar já são bloqueados offline | `pos.service.ts:104`, `:111`, `:121`, `:146`, `:176` | Mantido (§2.8) |

O que funciona e fica: venda online numa transação com estoque, financeiro e outbox (`pos.repository.ts:196-359`),
espelho em Vendas por pendência (`pos-sales-sync.ts`, `pos.repository.ts:565-575`), trava fiscal no cancelamento
(`pos.repository.ts:390`), NFC-e pela F4 (`IssueFromOriginButton`, `src/pages/PosPage.tsx:923`; REQ-F4-002).

## 2. Decisões

Cada item traz **decisão**, **motivo**, **alternativa rejeitada** e **como testar**. O custo se estiver errada está na §6.

### 2.1 Terminal × turno × sessão

- **Decisão.**
  - **Terminal** (`pos_terminals`, D1) = o ponto físico de venda ("Caixa 1", "Caixa 2"): pertence a uma unidade de
    negócio (ou a nenhuma, em empresa sem unidade), aponta o estabelecimento fiscal (ADR-0005) e o depósito padrão de
    saída (decisão 20 do plano). Código único por empresa. Configurar terminal exige `pos.approve`.
  - **Turno** = uma linha de `pos_cash_registers` (o nome da tabela fica; `COMMENT` diz "turno"). Um operador (quem
    abriu: `created_by`; o texto `operator` continua só para exibição), um terminal, um período. **Um turno aberto por
    terminal**, garantido pelo banco: índice único parcial `(tenant_id, company_id, terminal_id) WHERE status IN
    ('aberto','fechando') AND deleted_at IS NULL`. Vários terminais da mesma unidade abrem ao mesmo tempo.
  - **Sessão** = o login da pessoa no navegador. Não é turno: sair do sistema não fecha o turno, e outra pessoa que
    entrar no mesmo terminal vê o turno aberto, mas só opera se for o operador ou tiver `pos.edit` sem "só os seus".
  - **Aparelho** (`pos_devices`, D6) = o navegador onde o PDV roda (id gerado no primeiro uso, §2.6). Liga a fila
    offline a um terminal. Não é terminal: um terminal pode ter mais de um aparelho (troca de tablet), um aparelho
    serve a um terminal por vez.
  - **Transição na D1** (o caminho antigo só sai na D2/D3): `terminal_id` nasce preenchido pelo backfill ("Caixa 1" por
    unidade que tem turno no histórico e um "Caixa 1" sem unidade para o legado); enquanto o caminho antigo
    (`openRegister`, que não conhece terminal) existir, um gatilho `BEFORE INSERT` preenche `terminal_id` nulo com o
    "Caixa 1" da unidade da linha. Com isso o índice por terminal cobre o caminho antigo, e a D1 **remove** na mesma
    migração os índices por unidade e por empresa (`uq_pos_cash_registers_one_open_per_unit`,
    `uq_pos_cash_registers_one_open_per_company_legacy`); o `down/` os recria (e falha com mensagem clara se houver dois
    turnos abertos na mesma unidade). A L1 torna `terminal_id NOT NULL` e remove o gatilho de preenchimento.
- **Motivo.** Decisão 9 do plano; H7. Turno com terminal permite fechar por gaveta, que é como o dinheiro existe.
- **Alternativa rejeitada.** Tabela nova de turnos (perde o histórico e as FKs de `pos_sales.register_id` e
  `pos_cash_movements.register_id`); manter "um caixa por unidade" (loja com duas frentes não opera).
- **Como testar.** D1: `it('segundo turno aberto no mesmo terminal é recusado pelo banco')`, `it('dois terminais da
  mesma unidade abrem ao mesmo tempo')`, `it('caminho antigo abre turno e ganha o Caixa 1 da unidade')`,
  `it('backfill cria Caixa 1 por unidade e liga os turnos antigos')`.

### 2.2 Estados do turno e quem pode o quê

- **Decisão.** Diagrama (texto):

  ```text
                    abrir (pos.create)
     (nenhum) ───────────────────────────► ABERTO ◄──────────────────────────────┐
                                            │  ▲                                  │
                       iniciar fechamento   │  │ cancelar fechamento              │ reabrir
                       (pos.edit)           ▼  │ (pos.edit)                       │ (pos.approve + motivo
                                          FECHANDO                                │  + prévia + previewHash;
                                            │                                     │  só o último turno do
           fechar (pos.edit + previewHash)  │                                     │  terminal; terminal sem
     ┌──────────────────────────────────────┼──────────────────────────┐          │  outro turno aberto)
     ▼ todas as formas com diferença 0      ▼ alguma forma com diferença ≠ 0       │
   FECHADO                               DIVERGENTE (justificativa por forma) ────┤
     │                                      │  └─ aceitar divergência (pos.approve, evento; estado não muda)
     └──────────────────────────────────────┴─────────────────────────────────────┘

   Forçar fechamento (`forceClose`: pos.approve + motivo + prévia): ABERTO|FECHANDO → FECHADO|DIVERGENTE quando a
   guarda de pendência offline (§2.9) recusaria. "reaberto" não é estado: é o evento `reabertura`.
  ```

  - `fechar` também é aceito direto de `aberto` (a passagem por `fechando` acontece na mesma transação). Com
    **fechamento cego** ligado (`pos_settings.blind_closing`, D1), é obrigatório passar por `fechando`.
  - Em `fechando`: venda **online nova** → `409 POS_SHIFT_CLOSING` ("O caixa está em fechamento. Cancele o fechamento
    para vender."); sangria e suprimento → o mesmo 409; venda **offline** feita antes do início do fechamento
    (`soldAt` anterior ao evento `fechamento_iniciado`) é aceita e invalida a prévia (o operador refaz a contagem com o
    número novo).
  - Em `fechado`/`divergente`: venda online → `409 POS_SHIFT_CLOSED`; venda offline só chega depois de fechamento
    forçado (§2.6, `late_sync`).
  - **Reabrir** só o **último** turno do terminal (`409 POS_SHIFT_REOPEN_NOT_LATEST` se já houve turno depois) e só
    se o terminal não tiver outro turno aberto (`409 POS_SHIFT_ALREADY_OPEN`). O fechamento anterior **nunca é
    apagado** (§2.4).
  - **Permissões** (significado da A1):

    | Ação | Permissão | "Só os seus" (`ownOnly` em `pos`) |
    |---|---|---|
    | Abrir turno, vender, sangria, suprimento | `pos.create` | só no turno que a pessoa abriu |
    | Iniciar/cancelar fechamento, fechar (com ou sem diferença) | `pos.edit` | só o próprio turno |
    | Baixar agora uma venda com pendência de estoque | `pos.edit` | só vendas do próprio turno |
    | Cancelar (estornar) venda, estornar pendência | `pos.delete` + prévia + `previewHash` | só vendas do próprio turno |
    | Reabrir, forçar fechamento, aceitar divergência | `pos.approve` + motivo + prévia + `previewHash` | não se aplica (quem aprova vê a empresa) |
    | Configurar terminal, ligar a venda offline, desativar aparelho | `pos.approve` | não se aplica |
    | Registrar o aparelho no terminal (primeiro uso, com offline ligado) | `pos.create` | — |

    Quem aprova pode ser o próprio operador se tiver `pos.approve` (dono que opera o caixa): permitido e registrado,
    como no padrão "sem alçada" da decisão 17. Até a onda 0 cancelar exigia `pos.edit` e reabrir `pos.edit` (H3); desde o
    FIX-F5-O0 as rotas antigas (`pos.handlers.ts`) já exigem `pos.delete` e `pos.approve` e aplicam o "só os seus"
    pelo dono do turno (caixa atual de outro → nenhum caixa; turno ou venda alheios → `403 ACCESS_OWN_ONLY`); a D2/D3
    mantêm a regra ao reescrever o serviço.
  - **Vendedor no caixa (R-F5-06):** o preset `vendedor` tem `pos` ver/criar/**editar** com "só os seus", igual ao
    `operador_caixa`: abre, vende, lança sangria/suprimento e **fecha o próprio turno** (senão abriria um turno que não
    consegue fechar); não cancela venda (`pos.delete`) nem reabre (`pos.approve`).
  - **Cancelar venda em dinheiro sem turno aberto** (decisão FIX-F5-O0): a devolução em dinheiro sai da gaveta do turno
    **atual** do terminal (§2.3), então cancelar venda com pagamento em dinheiro **exige um turno aberto** naquele
    terminal; sem turno aberto → `409 POS_SHIFT_REQUIRED` ("Abra um turno no caixa para devolver o dinheiro e depois
    cancele a venda."). Não há caminho "por aprovação" sem gaveta: dinheiro que sai sem turno não fecha em lugar
    nenhum. Venda paga só em Pix/cartão/outras formas cancela sem turno aberto (o estorno da forma não passa pela gaveta).
  - "Só os seus" da venda = vendas cujo turno foi aberto pela pessoa (resolve H13; a venda passa a ter dono pelo turno).
- **Motivo.** Risco 3 do plano; regra 6 (confirmação vinculada); Plano §18.16. `fechando` existe para o fechamento cego
  e para a contagem demorada: sem ele, cada venda que chega durante a contagem invalida a prévia.
- **Alternativa rejeitada.** `fechando` só dentro da transação (inútil para contar dinheiro com calma); reabrir qualquer
  turno antigo (venda nova entraria num dia já conciliado).
- **Como testar.** D2: `it('abre um turno por terminal')`, `it('em fechamento recusa venda online nova')`,
  `it('reabrir sem pos.approve → 403')`, `it('reabrir turno que não é o último → 409')`, `it('operador só fecha o
  próprio turno')`.

### 2.3 Fechamento por forma de pagamento, com trava

- **Decisão.**
  - **Esperado por forma** (função pura `closing.ts`, D2, tudo em centavos inteiros):
    - dinheiro = inicial + Σ dinheiro **entregue** nas vendas do turno − Σ **troco** dessas vendas + Σ suprimentos −
      Σ sangrias − Σ devoluções em dinheiro de cancelamentos **feitos neste turno**;
    - cada outra forma (Pix, débito, crédito, vale, voucher, fiado, crediário, link) = Σ pagamentos da forma nas vendas
      do turno − Σ estornos da forma em cancelamentos feitos neste turno;
    - venda do turno cancelada **no próprio turno** entra nas duas parcelas e se anula; cancelada num turno posterior
      não muda este (o estorno é do turno em que o cancelamento acontece, corrigindo H8).
  - **Troco** (corrige H6): a venda guarda `change_cents` (coluna nova em `pos_sales`, `bigint NOT NULL DEFAULT 0
    CHECK (change_cents >= 0)`, criada pela **D1** porque a D2 já usa). Regra no servidor (D3): `Σ pagamentos −
    troco = total`, senão `422 POS_PAYMENTS_MISMATCH`; troco só pode sair de dinheiro (`troco ≤ Σ dinheiro entregue`,
    senão `422 POS_CHANGE_INVALID`). Backfill das vendas antigas: `change_cents = min(max(0, Σ pagamentos − total), Σ dinheiro recebido)`
    quando houver pagamento em dinheiro (é o troco que o caixa devolveu, e troco nunca passa do dinheiro que entrou — o
    excesso pago em cartão ou Pix não vira troco; FIX-F5-O0); venda cujo excesso passa do dinheiro recebido entra no
    relatório da migração como "troco inferido limitado"; o relatório da migração lista quantas vendas
    ganharam troco inferido. Turnos já fechados **não** são recalculados (o fechamento gravado é fato histórico).
  - **Cartão e Pix conferidos**: com TEF (D4), o esperado de débito/crédito sai das transações `aprovada` ligadas às
    vendas do turno, e a tela mostra lado a lado o registrado no PDV e o aprovado no TEF; diferença entre os dois é
    divergência própria ("cartão registrado sem transação aprovada"). Sem TEF, o informado é o total do relatório da
    maquininha que o operador digita. Pix: o informado é o que o operador confere no extrato/aplicativo; a conferência
    contra o banco é da conciliação bancária da F3.
  - **Diferença**: por forma, `informado − esperado`. Qualquer forma com diferença ≠ 0 exige justificativa (texto de
    10 a 500 caracteres) naquela linha, senão `422 POS_CLOSING_JUSTIFICATION_REQUIRED`; o turno fica `divergente`.
    Todas zero → `fechado`. A "aceitação da divergência" por quem tem `pos.approve` é um evento posterior
    (`divergencia_aceita`), sem mudar o estado nem os números.
  - **Prévia e hash**: `previewHash` = SHA-256 do JSON canônico `{ shiftId, version, status, linhas: [forma,
    esperadoCents], quantidadeDeVendas, últimaVenda: [created_at, id], quantidadeDeMovimentos }`. Com fechamento cego,
    a prévia devolve o hash e as formas **sem** os valores esperados; os valores aparecem depois que o informado é
    gravado.
  - **Trava** (corrige H4), na ordem fixa **T1…T7 da ADR-0007 §2.9**: T1 documento de origem (o portão da operação),
    T2 reservas do próprio dono e criação de lote, T3 `inventory_item_stock`, T4 `inventory_stock_balances`, T5
    `inventory_location_balances`, **T6 documentos vinculados** e T7 escritas que só inserem. No PDV:
    - **O turno (`pos_cash_registers`) é sempre T6**, nunca T1 (regra "T1 ou T6, nunca os dois", ADR-0007 §2.9 (a)), e é
      **o último a ser travado** em qualquer transação que o toque. A venda trava com `FOR SHARE`; fechamento,
      `forceClose`, reabertura, início/cancelamento do fechamento, sangria, suprimento e cancelamento com devolução em
      dinheiro travam com `FOR UPDATE`.
    - **Venda do PDV** (D3) e **venda offline** (D6): a venda **nasce** na transação, então não há linha de venda a
      travar em T1; o portão é a **reivindicação de idempotência** (`INSERT … ON CONFLICT` em `pos_finalize_idempotency`,
      e em `pos_offline_sales` na D6), feita **antes** de qualquer trava de estoque — a única espera possível ali é a de
      outra transação com a mesma chave. Depois: **T2** vazio (a venda do PDV não tem reserva própria; `consumeReservation`
      não é usado — reservas de outros donos só reduzem o disponível, ADR-0007 §2.8) → **T3–T5** pela
      `StockLedgerPort.post` (FEFO dentro do razão) → **T6** `SELECT … FOR SHARE` no turno e conferência do estado →
      **T7** gravação da venda, pagamentos, financeiro da F3, outbox, espelho em Vendas e auditoria. Uma conferência
      rápida do estado do turno, sem trava, acontece no preparo, só para falhar cedo.
    - **Cancelar venda** (D3): T1 = a venda (`pos_sales … FOR UPDATE`) → T3–T5 (`post` do estorno pelo valor exato) →
      T6 turno **atual** do terminal com `FOR UPDATE` quando há devolução em dinheiro → T7.
    - **Baixar agora** uma venda com pendência de estoque (D6): T1 = a venda pendente (`FOR UPDATE`) → T3–T5 → T7; não
      trava turno (o turno da venda pode já estar fechado).
    - **Fechar / `forceClose` / reabrir / iniciar ou cancelar fechamento** (D2): só T6 (`FOR UPDATE` no turno) e T7; não
      trava estoque. Reconfere estado e `previewHash` (mudou → `409 POS_SHIFT_PREVIEW_STALE`); `close` chama a guarda de
      pendência offline (§2.9); grava `pos_shift_closing_lines`, o evento e o estado final.
    - **Sangria / suprimento**: só T6 (`FOR UPDATE`; serializa com outras sangrias e com o fechamento e espera as vendas
      em andamento) e recálculo do dinheiro esperado sob a trava; depois T7.
    - O turno **não guarda total corrente**: nenhuma venda faz `UPDATE` na linha do turno (evita linha quente e
      impasse); `version` só muda nas transições de estado e nos movimentos de caixa.
    - **Cobrança no cartão** (D4, `pos_card_transactions`): reivindica a chave e grava a linha `pendente` → turno
      `FOR SHARE` por último (estado e dono conferidos sob a trava) → trilha; a maquininha é chamada **fora** da transação
      e o resultado é gravado numa segunda transação que só trava a própria cobrança. Não trava estoque.
    - **Transição até a D3 (junção da onda 2, 13/12):** no caminho antigo (`/api/pos/sales/finalize` e o cancelamento
      antigo), a venda trava o turno `FOR SHARE` **antes** do estoque (a FK de `pos_sales` já tomava a trava ali) e o
      cancelamento lança o estorno em dinheiro (`estorno_venda`) no turno atual. Como as operações de turno (D2) só
      travam o turno e a cobrança (D4) trava o turno por último sem tocar estoque, não há ciclo hoje — provado em
      `f5-juncao-o2.integration.test.ts` (venda antiga × fechamento × cobrança × movimento manual de estoque no mesmo
      produto e terminal, 200 rodadas, nenhum `40P01`). A D3 troca venda **e** cancelamento juntos para a ordem desta
      seção (turno em T6, por último): trocar só um dos dois cria o ciclo turno ↔ estoque descrito no "Motivo".
  - **Sangria**: maior que o dinheiro esperado no momento → `409 POS_CASH_INSUFFICIENT` com o valor disponível.
    Cancelamento com devolução em dinheiro também respeita o dinheiro disponível do turno atual.
- **Motivo.** Risco 3; REQ-F5-052. Travar o turno em T6, **depois** do estoque (T3–T5), é o que impede o impasse: se a
  venda travasse o turno antes do estoque (`FOR SHARE`) e o fechamento ficasse esperando com `FOR UPDATE`, uma segunda
  venda que já segura o estoque e pede o turno entra na fila atrás do fechamento, enquanto a primeira espera o estoque da
  segunda: ciclo. Com o turno por último, quem segura o turno não pede mais nada além de inserções (T7).
- **Alternativa rejeitada.** Contador de vendas no turno (`version` incrementada a cada venda: linha quente e impasse);
  trava consultiva de aplicação (some com duas instâncias do servidor); fechar só o dinheiro (H5).
- **Como testar.** D2: `it('fechamento por forma: dinheiro, Pix, débito e crédito com esperado em centavos')` (inicial
  10000; venda em dinheiro de 2550 com 3000 entregues e troco 450; Pix 1000; sangria 5000 → dinheiro esperado 7550, Pix
  1000), `it('diferença sem justificativa → 422')`, `it('preview velho no fechamento → 409')`, `it('sangria acima do
  dinheiro em caixa → 409 POS_CASH_INSUFFICIENT')`; integração Postgres da D2 (`f5-pdv-turno-concorrencia`):
  `it('dois fechamentos simultâneos: um fecha, o outro 409')`; integração Postgres da D3 (que é quem grava a venda):
  `it('venda e fechamento simultâneos: a venda entra antes ou recebe 409 POS_SHIFT_CLOSED')` (100 repetições com
  barreira, nenhum impasse). D1: `it('backfill do troco infere Σ pagamentos − total só com dinheiro')`.

### 2.4 Reabertura com aprovação e histórico preservado

- **Decisão.**
  - `pos_shift_events` (D1) é **só-inserção** (gatilho que recusa `UPDATE`/`DELETE`). Tipos: `aberto`, `suprimento`,
    `sangria`, `estorno_venda` (R-F5-10, migração `20261213000380`: dinheiro devolvido ao cancelar venda, no turno atual, com a venda, o movimento e a chave), `fechamento_iniciado`, `fechamento_cancelado`, `fechamento` (com o resumo por forma), `fechamento_forcado`
    (com aparelhos e pendências que a guarda acusou), `reabertura` (motivo, quem aprovou, o `closing_seq` que deixou de
    valer), `divergencia_aceita`, `venda_apos_fechamento` (venda `late_sync`, §2.6). "Esperado recalculado" aqui é só **informação no evento**
    (quanto o esperado por forma seria com a venda tardia): o fechamento gravado (`pos_shift_closing_lines` e as
    colunas-resumo) é imutável e **não muda**; a venda tardia entra no turno original **marcada** (`late_sync = true`) e
    aparece à parte no histórico do turno. Corrigir os números exige reabrir (`pos.approve`) e fechar de novo
    (`closing_seq + 1`).
  - `pos_shift_closing_lines` (D1) também **só-inserção**, com `closing_seq` (1, 2, 3… por turno): cada fechamento grava
    um conjunto novo de linhas (forma, esperado, informado, diferença, justificativa). Reabrir não toca nas linhas.
  - As colunas-resumo do turno (`expected_amount_cents`, `informed_amount_cents`, `difference_cents`, `closed_at`) são
    um **espelho do fechamento vigente**: reabrir as limpa **depois** de gravar o evento `reabertura`; o histórico
    completo fica nas duas tabelas acima. A tela "Histórico do turno" lê as duas.
  - Reabrir: `pos.approve`, motivo (10–500 caracteres), prévia com o fechamento que deixa de valer e
    `previewHash` (`{ shiftId, version, status, closing_seq }`), idempotência. Fechar de novo gera `closing_seq + 1`.
- **Motivo.** H2, H3; REQ-F5-053; regra 6.
- **Alternativa rejeitada.** Guardar o fechamento anterior em colunas `previous_*` (só guarda um; o segundo reabrir
  apaga o primeiro); proibir reabrir (o erro de contagem precisa de caminho auditado).
- **Como testar.** D2: `it('reabrir mantém o fechamento anterior no histórico')` (fecha, reabre, fecha de novo: duas
  séries de linhas, `closing_seq` 1 e 2, evento `reabertura` com motivo e aprovador); D1: `it('pos_shift_events recusa
  UPDATE/DELETE')`, `it('pos_shift_closing_lines recusa UPDATE/DELETE')`.

### 2.5 Dinheiro: de reais para centavos sem destruir dado

- **Decisão.** Expand/migrate/contract (decisão 10 do plano):
  1. **Expandir (D1):** colunas `bigint` novas ao lado das antigas, com o mesmo `CHECK` em centavos:
     `pos_cash_registers.{initial,expected,informed}_amount_cents`, `difference_cents` (com sinal),
     `pos_cash_movements.amount_cents`, `pos_sales.{discount,subtotal,total,change}_cents`,
     `pos_sale_items.{unit_price,discount}_cents`, `pos_sale_payments.amount_cents`,
     `pos_finance_ledger_entries.amount_cents`. A quantidade fica `numeric(12,3)` e é lida por `numericToQtyMilli` (A5).
  2. **Backfill exato (D1):** `(coluna * 100)::bigint`, com conferência `coluna * 100 = trunc(coluna * 100)` em toda
     linha; qualquer linha com fração de centavo para a migração com `RAISE EXCEPTION` listando a tabela e a contagem
     (não deve haver: `numeric(12,2)`).
  3. **Convivência (D1 → L1):** gatilho `BEFORE INSERT OR UPDATE` por tabela: se só a antiga foi escrita, calcula a nova
     (`antiga * 100`, exato); se só a nova, calcula a antiga (`nova / 100`, exato em `numeric(12,2)`); se as duas vierem
     e não baterem → `POS_MONEY_COLUMNS_DIVERGENT`. No `UPDATE`, "escrita" = valor diferente do `OLD`. O caminho antigo
     (`pos.repository.ts`) continua funcionando sem edição até a D2/D3.
  4. **Ler e escrever em centavos (D2, D3):** o código novo lê e escreve só `*_cents`; `assertSafeCents` na borda;
     arredondamento só por `divideRoundHalfEven` (`backend/shared/src/rounding.ts:28`) e rateio só por
     `allocateProportionally` (`backend/shared/src/money.ts:170`). API nova `/api/pos/v2/*` só em centavos.
  5. **Contrair (L1):** depois da varredura que prova zero escrita nas colunas antigas (contagem por gatilho de
     auditoria temporário ou comparação de `pg_stat` + teste estático), a L1 troca o gatilho por um que **recusa**
     escrita na antiga. As colunas antigas **não são apagadas** na F5 (só leitura); a remoção física é decisão de
     uma fase posterior, com a sua própria migração.
- **Motivo.** H1; ADR-0001; REQ-F5-054; regra de migração não destrutiva da F5.
- **Alternativa rejeitada.** `ALTER COLUMN … TYPE bigint USING amount*100` (reescreve a tabela com trava exclusiva,
  quebra o código antigo na hora e não tem volta limpa); converter só no código (o banco continua aceitando fração).
- **Como testar.** D1: `it('backfill de centavos exato: 12,34 vira 1234 em todas as colunas')`, `it('escrever só a
  coluna antiga calcula a nova')`, `it('escrever a nova mantém a antiga igual')`, `it('as duas divergentes são
  recusadas')`, `it('caminho antigo continua gravando e a coluna nova acompanha')`; ciclo `up → down → up` com as
  colunas antigas intactas.

### 2.6 Idempotência da venda, aparelho e fila offline

- **Decisão.**
  - **Identidade da venda.** Toda venda do PDV v2 nasce com `clientSaleId` (UUID v4 gerado no navegador quando o
    carrinho começa) e `deviceId` (UUID do aparelho, §2.7). A **chave idempotente** é derivada, igual online e offline:
    `idempotencyKey = "pos-v2:" + deviceId + ":" + clientSaleId` (dentro do limite 16–128). Assim a venda online que deu
    timeout e foi para a fila **não duplica**: chega com a mesma chave.
  - **Fingerprint** = SHA-256 de `"pos-sale-v2:" + JSON canônico` (chaves em ordem, sem espaços) do **conteúdo
    comercial**: `terminalId`, `shiftId`, `clientId`, `vendor`, itens na ordem enviada (`productId`, `qtyMilli`,
    `unitPriceCents`, `discountCents`, `lotId`), `discountCents`, pagamentos na ordem (`method`, `amountCents`,
    `installments`, `tefTransactionId`), `changeCents`, `observations`. **Fora** do fingerprint: o envelope offline
    (`soldAt`, flag offline). Mesma chave + mesmo fingerprint → a venda existente com `replayed: true`, sem nova baixa;
    mesma chave + outro fingerprint → `409 POS_IDEMPOTENCY_CONFLICT` (corrige H9 e O5).
  - **Banco.** `pos_finalize_idempotency.fingerprint` (D3). Os índices únicos de chave **já existem** por unidade e por
    empresa sem unidade (baseline `:5268-5272`); como o terminal pertence a uma unidade, a chave derivada é única no
    escopo da venda e a D3 **não** cria índice novo. `pos_offline_sales` (D6) tem `UNIQUE (tenant_id, company_id,
    device_id, client_sale_id)`, mais `fingerprint`, `sold_at`, `received_at`, `state`, `conflicts jsonb`, `late_sync`,
    `payload jsonb` (o corpo recebido, **sem** dado de cartão) e `sale_id`.
  - **Fila local** (IndexedDB, §2.7), um registro por venda: `clientSaleId`, `deviceId`, `tenantId`, `companyId`,
    `terminalId`, `shiftId` do turno em que foi feita, `operatorUserId`, `soldAt` (relógio do aparelho, ISO com fuso),
    itens e pagamentos em centavos e milésimos, `changeCents`, `fingerprint` calculado no aparelho (o servidor recalcula;
    o do aparelho só serve para a tela detectar adulteração local), `state` e `reason`.
  - **Estados no aparelho:** `na_fila → enviando → aceita | pendencia_estoque | recusada`. Ao reabrir o navegador,
    `enviando` volta a `na_fila` e é reenviada (o servidor responde `replayed`). `aceita` sai da fila em até 24 h ou no
    "sair"; `pendencia_estoque` e `recusada` ficam visíveis até o servidor resolver (o servidor já guardou o corpo, então
    a pendência existe nos dois lados).
  - **Estados no servidor** (`pos_offline_sales.state`): `aceita`, `pendencia_estoque`, `recusada`; mais
    `resolved_at`/`resolved_by` quando alguém resolve a pendência.
  - **Turno da venda.** A venda offline entra no turno **`shiftId` que ela traz**, não no aberto agora (corrige O3). O
    turno precisa ser do terminal do aparelho e da empresa, senão `recusada` (`POS_OFFLINE_SHIFT_UNKNOWN`) — guardada no
    servidor para o gerente decidir.
  - **Relógio.** `soldAt` é guardado como declarado; `received_at` é o relógio do servidor; `pos_sales.created_at` é o
    recebimento. Se `soldAt` cair fora da janela do turno (abertura − 5 min até fechamento ou agora + 5 min), a venda
    entra mesmo assim com conflito `relogio_divergente`, e a data de negócio usada no financeiro é o `soldAt` limitado à
    janela, no fuso do estabelecimento (ADR-0002). A data da venda offline vai para `pos_sales.sold_at` (coluna nova,
    nula na venda online; criada pela D6).
- **Motivo.** Plano §18.18 ("fila local com identificador idempotente"), §18.10; risco 4; REQ-F5-056, REQ-F5-063.
- **Alternativa rejeitada.** Chave livre do carrinho no online e outra chave no offline (a venda que deu timeout e foi
  para a fila vira duas); fingerprint com `soldAt` (o mesmo conteúdo reenviado com relógio diferente viraria conflito);
  idempotência só pela chave (H9).
- **Como testar.** D3: `it('mesma chave e outro corpo → 409 POS_IDEMPOTENCY_CONFLICT')`, `it('mesma chave e mesmo corpo
  devolve a venda sem baixar de novo')`; D6: `it('mesma venda reenviada 3 vezes = 1 venda')`, `it('venda online que deu
  timeout e foi para a fila = 1 venda')`, `it('venda entra no turno em que foi feita, não no aberto agora')`; integração
  Postgres: `it('duas abas sincronizando a mesma fila ao mesmo tempo = 1 venda')`.

### 2.7 Cache local, tecnologia e limites (escopo F5)

- **Decisão.**
  - **Tecnologia:** IndexedDB nativo, banco `dz23-pdv`, stores `catalogo`, `fila`, `estado`; invólucro próprio
    (`src/features/pos/offline/idb.ts`, ~150 linhas) testado com `fake-indexeddb` (dependência só de teste). Registros
    com a chave composta por `tenantId:companyId`; a sincronização só envia os da empresa da sessão atual (registros de
    outra empresa no mesmo navegador aparecem como contagem, nunca são enviados com outra sessão). Duas abas: a
    sincronização usa `navigator.locks` (`dz23-pdv-sync`) quando o navegador tem; a garantia contra duplicidade é sempre
    a do servidor.
  - **O que pode ficar no aparelho:** catálogo vendável (id, nome, GTIN/SKU, preço em centavos, unidade, se controla
    lote), formas de pagamento permitidas offline, terminal, turno aberto (id, abertura), operador (id e nome) e a fila.
    **Nunca:** dado de cartão (número, trilha, CVV — também não passa pelo servidor, decisão 12), token de sessão além
    do que o navegador já guarda, senha, CPF do consumidor fora da venda pendente (some quando a venda é aceita).
  - **Criptografia e expiração:** não há chave segura no navegador; criptografar com chave guardada ao lado não protege
    nada. O cache é **dado operacional** e a ADR registra o risco (quem tem o aparelho lê o catálogo e a fila da própria
    empresa). Catálogo expira em **12 h**: catálogo vencido bloqueia venda offline nova ("Catálogo desatualizado:
    conecte para atualizar"). No **"sair"**, `catalogo` e `estado` (menos o `deviceId`) são apagados; a `fila` **não** é
    apagada enquanto tiver venda não aceita — o sistema avisa "Há N vendas sem enviar neste aparelho; elas ficam aqui
    até alguém da empresa entrar e enviar".
  - **Aparelho:** `deviceId` gerado no primeiro uso e guardado em `estado` (sobrevive ao "sair"); registrado no
    servidor (`POST /api/pos/v2/devices`, `pos.create`, só com a venda offline ligada) ligado ao terminal; trocar de
    terminal só com a fila vazia; desativar com `pos.approve`. Aparelho desconhecido ou desativado → venda offline
    `recusada` (`POS_DEVICE_NOT_REGISTERED`), guardada no servidor.
  - **Detecção de queda (corrige O1):** o PDV entra em "sem internet" quando um envio falha por rede/timeout (8 s) ou
    `navigator.onLine` é falso, e volta quando o heartbeat responde. O interruptor manual some (D6/D7; a L1 remove o
    código antigo).
  - **Limites:** venda offline **nasce desligada** por empresa (`pos_settings.offline_sales_enabled = false`, D1; liga
    em Configurações → Caixa com `pos.approve` e aviso do risco fiscal). Desligada: sem internet, a venda não é gravada
    e o carrinho fica na tela ("Sem internet: a venda offline está desligada nesta empresa"). Ligada: no máximo **500
    vendas** ou **24 h** de venda mais antiga na fila; aviso a partir de 400 vendas ou 20 h; no limite, bloqueia venda
    offline nova. Offline só **dinheiro e Pix**; cartão (TEF exige conexão) e as formas que criam recebível com cliente
    (fiado, crediário, vale, voucher, link) só online. Desconto manual só online. Lote não é escolhido offline (o
    servidor aplica FEFO na sincronização). Abrir/fechar/reabrir turno, sangria, suprimento, cancelamento, TEF e
    resolver pendência exigem conexão (O7 mantido).
- **Motivo.** Plano §18.18 (dados em cache, criptografia/expiração, IndexedDB, limites); decisão 11; REQ-F5-062.
- **Alternativa rejeitada.** `localStorage` (síncrono, ~5 MB, sem transação: O2); Service Worker com Background Sync
  (não existe em todos os navegadores e esconde o estado da fila de quem opera); biblioteca de banco local (dependência
  nova sem necessidade provada); apagar a fila no "sair" (perde venda).
- **Como testar.** D6 (navegador, `fake-indexeddb`): `it('fila guarda e lista em ordem de soldAt')`, `it('limite de
  500 vendas bloqueia nova venda offline com aviso')`, `it('sair apaga catálogo e estado e mantém a fila com venda
  pendente')`, `it('catálogo com mais de 12 h bloqueia venda offline')`; servidor: `it('empresa com offline desligado
  recusa a venda offline')`, `it('cartão offline é recusado')`.

### 2.8 Autoridade do servidor e conflitos por domínio (sem last-write-wins)

- **Decisão.** O servidor recalcula tudo (totais, troco, pagamentos, fingerprint) e decide. Tabela de conflitos:

  | Conflito na sincronização | Decisão | Estado no servidor | Baixa de estoque | Quem resolve |
  |---|---|---|---|---|
  | Preço cobrado ≠ preço do catálogo no recebimento | vale o **cobrado** (a venda aconteceu); `pos_sale_items.price_divergence_cents = catálogo − cobrado` (com sinal, por unidade); conflito `preco`. Abaixo do limite de desconto da empresa, entra marcada "precisa de aprovação do gerente" (alçada, abaixo) | `aceita` | sim | dentro do limite: gerente vê no relatório; abaixo: outra pessoa com `sales.approve` aprova ou contesta |
  | Sem saldo disponível em algum item | venda **concluída com pendência de estoque**: nada é baixado, nada fica negativo; **todos** os itens da venda ficam `stock_pending = true` (uma chamada ao razão, um efeito, tudo ou nada); conflito `estoque` com os produtos que faltaram | `pendencia_estoque` | não (até resolver) | `pos.edit`: "baixar agora" quando o saldo chegar (custo médio do momento da baixa, registrado); `pos.delete`: estornar a venda (prévia + hash) |
  | Item fora do catálogo (excluído/inativo) | entra com o nome e o preço gravados no aparelho, conflito `catalogo_ausente`, sem baixa | `pendencia_estoque` | não | como acima (reativar o produto ou estornar) |
  | Turno da venda fechado | não acontece pela guarda (§2.9); se aconteceu por fechamento **forçado**, a venda entra no turno original com `late_sync = true`, evento `venda_apos_fechamento` com o esperado recalculado por forma; o fechamento gravado **não muda** | `aceita` (ou `pendencia_estoque`) | conforme o saldo | quem tem `pos.approve` decide reabrir e fechar de novo; nenhuma rotina altera o fechamento sozinha |
  | Pagamento em cartão ou forma não permitida offline | recusada | `recusada` (`POS_OFFLINE_CARD_NOT_ALLOWED` / `POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED`) | não | gerente: lançar online ou descartar com motivo |
  | Mesma `clientSaleId` com outro fingerprint | recusada; a primeira vale | `recusada` (`POS_IDEMPOTENCY_CONFLICT`) | não | suporte (indica adulteração ou erro) |
  | Turno desconhecido / de outro terminal; aparelho não registrado | recusada | `recusada` | não | gerente |
  | Relógio do aparelho fora da janela do turno | aceita, conflito `relogio_divergente`, data de negócio limitada à janela | `aceita` | sim | gerente vê |
  | A F3 recusa a data do financeiro (período travado) | recusada com o código da F3 | `recusada` | não (transação desfeita) | financeiro |

  - A pendência de estoque usa `SAVEPOINT` em volta da chamada à `StockLedgerPort` (T3–T5): `INVENTORY_INSUFFICIENT_STOCK`
    → volta ao savepoint (as travas de estoque tomadas depois dele são desfeitas) e segue para T6 (turno `FOR SHARE`) e
    T7 gravando a venda com `stock_pending`. A pendência fica no documento do PDV, fora do razão (ADR-0007 §2.11). Venda **online** sem saldo continua `409
    INVENTORY_INSUFFICIENT_STOCK` (decisão 5): só a venda offline pode virar pendência, porque já aconteceu.
  - "Recusada" **nunca** é descartada: o corpo fica em `pos_offline_sales.payload` e aparece em "Pendências do caixa".
  - **Alçada (SEG-13).** A venda não se perde nem se recusa por preço, mas o servidor confere, item a item, o preço cobrado com o
    catálogo e com o limite de desconto da empresa. Item abaixo do limite (ou fora do catálogo, quando há limite) → `approval_state =
    'pendente'` com a diferença em centavos; o que saiu acima do catálogo não compensa. A lista mostra quem vendeu e o aparelho; o sino
    avisa quem tem `sales.approve`. Aprovar ou contestar (com motivo) exige essa permissão e **outra pessoa**, uma vez só, também no
    banco; fica na trilha. Contestar registra: não estorna a venda nem mexe no caixa ou no estoque. A venda de quem já
    tem `sales.approve`, no próprio turno, não gera pendência: a mesma regra do caixa com internet, em que essa pessoa dá o desconto
    sozinha. Havendo pendência, quem vendeu nunca decide a própria venda, tenha ou não a permissão.
- **Motivo.** Plano §18.18 ("autoridade do servidor", "resolução de conflitos por domínio"); §4.1 item 14; risco 4;
  REQ-F5-064; ADR-0007 (nunca negativo).
- **Alternativa rejeitada.** Recusar a venda sem saldo (a mercadoria já saiu; a venda sumiria); baixar e deixar negativo
  (decisão 5); baixar parcialmente os itens com saldo (várias chamadas fora da ordem de travas; o resto do estoque fica
  certo, mas a venda fica meio baixada e o estorno complicado); preço do catálogo vencendo o cobrado (o caixa recebeu
  outro valor).
- **Como testar.** D6: `it('venda sem saldo vira pendência e não grava negativo')`, `it('preço diferente grava o cobrado
  e a divergência')`, `it('item fora do catálogo entra com o nome gravado e sem baixa')`, `it('baixar agora usa o custo
  do momento')`, `it('recusada fica guardada no servidor')`.

### 2.9 Pendências visíveis e fechamento que nunca engole venda pendente

- **Decisão.**
  - **No PDV:** selo no cabeçalho ("Sem internet — 3 vendas na fila" / "3 vendas esperando internet") e painel
    "Pendências do caixa" com o estado de cada venda (`na_fila`, `enviando`, `aceita`, `pendencia_estoque`, `recusada`
    com o motivo). O contador sai da fila real (corrige O6: hoje `pendingSync: 0` fixo em `pos.service.ts:238`).
  - **Heartbeat:** `POST /api/pos/v2/devices/:id/heartbeat` com `terminalId`, `pendingCount` e `oldestSoldAt`, a cada
    60 s com o PDV aberto e online, ao reconectar e ao fim de cada rodada de sincronização. Grava em `pos_devices`
    (`last_heartbeat_at`, `pending_count`, `oldest_sold_at`); não grava auditoria (é telemetria).
  - **Guarda do fechamento** (`ShiftCloseGuard`, porta entregue pela D2, implementação real na D6): ao fechar, para os
    aparelhos ligados ao terminal do turno, recusa com `409 POS_SHIFT_HAS_PENDING_SYNC` (mensagem com os aparelhos, o
    número de vendas e a mais antiga) se algum tiver (a) `pending_count > 0` no último heartbeat, ou (b) último
    heartbeat **mais antigo que 5 minutos** com a venda offline ligada — aparelho sem notícia conta como "talvez com
    venda pendente". Com a venda offline desligada na empresa, a guarda libera (não há fila).
  - **Forçar:** só `pos.approve`, motivo e prévia com a lista que a guarda acusou (`previewHash` inclui os
    `pending_count` e `last_heartbeat_at`); evento `fechamento_forcado`. A venda que chegar depois entra como `late_sync`
    (§2.8). Se o aparelho perdeu a fila (dados do navegador apagados), o servidor ainda mostra o último `pending_count`
    conhecido no evento — a perda fica registrada, nunca silenciosa.
  - A D2 entrega a porta com uma implementação que sempre libera e o teste "porta chamada antes de fechar"; a D6 liga a
    real.
- **Motivo.** Plano §18.18 ("identificação de ações pendentes"; "não permitir fechamento silencioso de caixa com
  pendências não reconciliadas"); REQ-F5-065.
- **Alternativa rejeitada.** Confiar só no `pending_count > 0` (aparelho que caiu antes de mandar o heartbeat deixaria
  fechar); bloquear para sempre (tablet quebrado travaria o caixa: por isso existe o forçar aprovado).
- **Como testar.** D6: `it('turno com pendência não fecha; forçar exige approve')`, `it('aparelho sem heartbeat há mais
  de 5 min bloqueia o fechamento')`, `it('venda após fechamento forçado entra como late_sync sem mudar o fechamento')`;
  `pos-shift-close-guard.test.ts`.

### 2.10 Sincronização e auditoria após reconexão

- **Decisão.**
  - O executor (`sync-runner.ts`) envia **uma venda por vez, em ordem de `soldAt`** (empate por `clientSaleId`).
  - Erro de uma **não para** as seguintes (corrige O4): resposta de negócio (`aceita`, `pendencia_estoque`,
    `recusada`) marca a venda e segue; erro de rede, timeout ou 5xx deixa `na_fila` e tenta de novo com espera crescente
    (5 s, 15 s, 60 s, até 5 min); `401` para a rodada (sessão vencida; a fila fica e o PDV pede login); `403` para a rodada
    daquela sessão (outra pessoa com permissão pode enviar).
  - Trilha de auditoria na transação de cada venda (`recordAuditInForeignTransaction`):
    `pos.offline_sale.accepted`, `pos.offline_sale.pending`, `pos.offline_sale.rejected`, `pos.offline_sale.resolved`;
    no turno: `pos.shift.opened`, `pos.shift.closing_started`, `pos.shift.closing_canceled`, `pos.shift.closed`,
    `pos.shift.divergent`, `pos.shift.reopened`, `pos.shift.force_closed`, `pos.shift.divergence_accepted`;
    `pos.cash.sangria`, `pos.cash.suprimento`; `pos.device.registered`, `pos.device.deactivated`. A auditoria guarda o
    ator da sincronização e o operador do turno.
  - Estoque e financeiro da venda offline saem pelos **mesmos** caminhos da venda online (D3): `StockLedgerPort`, F3,
    outbox, espelho em Vendas (que a B8 ignora por ser origem `pdv`). Nada de caminho paralelo.
- **Motivo.** Plano §18.18 ("sincronização e auditoria após reconexão"); risco 4.
- **Alternativa rejeitada.** Lote único com todas as vendas (uma falha desfaz todas, ou meio lote fica no ar);
  envio paralelo (ordem de baixa de estoque imprevisível).
- **Como testar.** D6: `it('sync continua depois de uma pendência de estoque')`, `it('contador de pendências bate com a
  fila')`, `it('enviando volta a na_fila ao recarregar e não duplica')`.

### 2.11 NFC-e da venda offline

- **Decisão.** A NFC-e da venda offline é emitida **depois** que o servidor aceita a venda, pelo fluxo de emissão por
  origem da F4 (o mesmo botão/rotina da venda online; a F5 não altera `backend/api/src/fiscal/**`). A data/hora real da
  venda fica gravada na venda (`pos_sales.sold_at`) e aparece no aviso da tela ("Venda feita sem internet às 14:32;
  nota emitida às 15:10"); a data/hora de emissão da nota é a que o emissor aceitar no momento da emissão — **nunca**
  retroativa — e o que pode ou não constar sobre o horário real da venda é **a confirmar na fonte oficial (K1)**. Venda
  com `pendencia_estoque` pode ter nota (fiscal não depende de estoque); item `catalogo_ausente` sem dado fiscal deixa a
  venda com `fiscal.canIssue = false` e o motivo. Nenhuma numeração fiscal é gerada no aparelho. Contingência offline
  própria da NFC-e (emissão no aparelho sem internet) fica na **F10**.
- **Motivo.** Decisão 11 do plano; Plano §18.17 ("contingência fiscal só conforme modalidade oficial; não inventar
  emissão offline") e §18.18 ("operação fiscal offline só quando permitida pela regra oficial").
- **Alternativa rejeitada.** Emitir em contingência a partir do navegador (exige certificado e modalidade oficial no
  aparelho: F10); não emitir a nota da venda offline (venda sem documento fiscal).
- **Como testar.** D6/J2: `it('venda offline aceita oferece a emissão com o aviso do horário')`; D3: a resposta traz
  `fiscal: { canIssue, reason }`.

## 3. Conferência contra o Plano Mestre §18.18

| Item do §18.18 | Decisão nesta ADR |
|---|---|
| Dados permitidos em cache local e criptografia/expiração | §2.7 (lista do que pode e do que nunca pode; sem criptografia por falta de chave segura, risco registrado; catálogo 12 h; "sair" apaga catálogo e estado) |
| IndexedDB ou tecnologia escolhida após ADR | §2.7 (IndexedDB nativo, `dz23-pdv`, invólucro próprio, `fake-indexeddb` nos testes) |
| Fila local com identificador idempotente | §2.6 (`deviceId` + `clientSaleId`, chave derivada igual online/offline, fingerprint, índice único) |
| Autoridade do servidor na reconciliação | §2.8 (servidor recalcula e decide; preço cobrado vale por ser fato) |
| Resolução de conflitos por domínio | §2.8 (tabela) |
| Limites de operação sem conexão | §2.7 (desligada por padrão, 500 vendas / 24 h, só dinheiro e Pix, sem desconto manual, demais ações online) |
| Identificação de ações pendentes | §2.9 (selo, painel, heartbeat) |
| Sincronização e auditoria após reconexão | §2.10 |
| "Não usar last-write-wins em dinheiro, estoque, numeração fiscal ou documentos" | §2.8 e §2.11 (nada de numeração no aparelho) |
| "Não permitir fechamento silencioso de caixa com pendências" | §2.9 |

## 4. O que existe vira o quê (`src/services/pos.service.ts:35-205` e `src/stores/posStore.ts`)

| Hoje | Vira | Tarefa |
|---|---|---|
| `isOffline()` lê o interruptor (`pos.service.ts:35-37`) | estado de conexão detectado + `offline_sales_enabled` da empresa | D6 |
| `offlineUnavailable` (`:39-44`) para abrir, fechar, reabrir, sangria, cancelar | mantido, com as mensagens da §2.7 | D6/D7 |
| `cacheSales` mescla vendas locais não sincronizadas (`:51-57`) | painel "Pendências do caixa" lido da fila IndexedDB | D6/D7 |
| `expectedCashFor` no navegador (`:64-80`; `posStore.ts:99-113`) | prévia do fechamento do servidor (`closingPreview`); nada calculado no navegador | D2/D7 |
| `finalizeSale` offline grava no zustand (`:164-168`; `posStore.ts:178-192`) | `offline-queue.enqueue` com `clientSaleId`, `deviceId`, `shiftId`, `soldAt` | D6 |
| `finalizeSale` online com chave do carrinho (`:171-173`) | `/api/pos/v2/sales` com a chave derivada `pos-v2:<deviceId>:<clientSaleId>` | D3/D6 |
| `syncOffline` em laço que para no erro, sem turno nem hora (`:182-205`) | `sync-runner.runSync` (§2.10) contra `POST /api/pos/v2/devices/:id/sales` | D6 |
| `registerCashMovement` sem idempotência no servidor (`:140-153`) | `cashMovement` com `idempotencyKey` | D2 |
| `reopenRegister` (`:120-128`; `posStore.ts:151-165`) apaga o fechamento | `reopen` com `pos.approve`, motivo, prévia e histórico | D2 |
| `dashboard.pendingSync: 0` fixo (`:238`) | contagem real da fila | D6/D7 |
| `posStore` persistido no `localStorage` (`posStore.ts:215`) | removido do caminho do PDV (a fila é o IndexedDB) | L1 |

## 5. Erros (código, HTTP, próxima ação na mensagem)

| Código | HTTP | Quando |
|---|---|---|
| `POS_SHIFT_ALREADY_OPEN` | 409 | terminal já tem turno aberto ou em fechamento — "Feche o turno atual ou use outro caixa." |
| `POS_SHIFT_NOT_FOUND` | 404 | turno inexistente, de outra empresa ou alheio para "só os seus" (igual ao inexistente) |
| `POS_SHIFT_CLOSING` | 409 | venda online nova, sangria ou suprimento em turno `fechando` — "Cancele o fechamento para continuar." |
| `POS_SHIFT_CLOSED` | 409 | venda online em turno fechado — "Abra um turno para vender." |
| `POS_SHIFT_REQUIRED` | 409 | cancelar venda com pagamento em dinheiro sem turno aberto no terminal (§2.2, FIX-F5-O0) — "Abra um turno no caixa para devolver o dinheiro e depois cancele a venda." |
| `POS_SHIFT_PREVIEW_STALE` | 409 | prévia mudou (venda nova, movimento, pendência) — "Confira a prévia de novo." |
| `POS_CLOSING_JUSTIFICATION_REQUIRED` | 422 | diferença ≠ 0 sem justificativa na forma |
| `POS_CASH_INSUFFICIENT` | 409 | sangria ou devolução em dinheiro acima do disponível — com o valor disponível |
| `POS_SHIFT_HAS_PENDING_SYNC` | 409 | guarda da §2.9 — com aparelhos, quantidade e a venda mais antiga; "Sincronize os aparelhos ou peça a um gerente para forçar o fechamento." |
| `POS_SHIFT_REOPEN_NOT_LATEST` | 409 | reabrir turno que não é o último do terminal |
| `POS_IDEMPOTENCY_CONFLICT` | 409 | mesma chave, outro conteúdo |
| `POS_PAYMENTS_MISMATCH` / `POS_CHANGE_INVALID` | 422 | pagamentos − troco ≠ total / troco maior que o dinheiro entregue |
| `POS_TEF_TRANSACTION_REQUIRED` | 422 | cartão sem transação TEF aprovada (com TEF configurado, D3/D4) |
| `POS_OFFLINE_DISABLED` | — (estado `recusada`) | venda offline com a chave da empresa desligada (desligada depois que a venda entrou na fila: a venda fica guardada no servidor, nunca perdida) |
| `POS_OFFLINE_CARD_NOT_ALLOWED` / `POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED` | — (estado `recusada`) | forma não permitida offline |
| `POS_OFFLINE_SHIFT_UNKNOWN` / `POS_DEVICE_NOT_REGISTERED` | — (estado `recusada`) | turno ou aparelho que não batem |
| `POS_MONEY_COLUMNS_DIVERGENT` | erro do banco | colunas em reais e em centavos divergentes (§2.5) |
| `INVENTORY_INSUFFICIENT_STOCK` | 409 | venda **online** sem saldo (ADR-0007) |

Todas no formato `{ code, message }` em português (REQ-F5-105; corrige H12). Nas rotas `/api/pos/v2/*`, `403` vem
antes de qualquer leitura que revele existência.

## 6. Decisões tomadas em autonomia (com custo se erradas)

| Decisão | Custo se errada |
|---|---|
| Terminal novo; turno = linha de `pos_cash_registers` (§2.1) | Baixo: o legado vira "Caixa 1"; se a dona quiser turno por operador sem terminal, basta um terminal por pessoa. |
| Remover na D1 os índices "um caixa por unidade/empresa" e trocar pelo índice por terminal com gatilho de preenchimento (§2.1) | Médio: se o gatilho falhar, o caminho antigo abriria dois turnos no mesmo terminal — coberto pelo índice novo (o banco recusa) e pelo teste da D1. |
| Estado `fechando` persistido, com início e cancelamento (§2.2) | Baixo: um operador pode esquecer o caixa em `fechando` e travar vendas daquele terminal; a tela mostra e `cancelar fechamento` resolve. |
| Fechamento por todas as formas, com justificativa obrigatória em qualquer diferença (§2.3) | Baixo: mais digitação no fechamento; a empresa pode usar fechamento cego ou aceitar divergência depois. |
| Troco como coluna própria e backfill inferido `Σ pagamentos − total` (§2.3) | Médio: venda antiga com pagamento a maior por erro de digitação ganha "troco" inferido; só afeta turnos abertos no momento da migração (fechados não são recalculados) e o relatório da migração lista os casos. |
| Turno sempre em T6 (documento vinculado), travado **depois** do estoque T3–T5 (§2.3, ADR-0007 §2.9) | Alto se errado (impasse ou venda em turno fechado); por isso a prova é integração Postgres com 100 repetições e barreira (D3). |
| Fechamento anterior preservado em tabelas só-inserção com `closing_seq` (§2.4) | Nenhum relevante: só cresce o histórico. |
| Colunas em reais **não** apagadas na F5 (§2.5) | Baixo: espaço em disco; a remoção física fica para uma fase posterior com migração própria. |
| Chave da venda derivada de `deviceId` + `clientSaleId` também online (§2.6) | Baixo: o navegador precisa gerar o `deviceId` mesmo com a venda offline desligada (gera sempre; só o registro no servidor depende da chave). |
| Fingerprint sem `soldAt` (§2.6) | Baixo: duas vendas idênticas legítimas precisam de `clientSaleId` diferentes — o que já acontece (um por carrinho). |
| Sem criptografia do IndexedDB (§2.7) | Médio: aparelho roubado expõe catálogo e fila da empresa (sem cartão, sem senha). Mitigação: "sair" apaga catálogo e estado; a fila é curta (≤ 500/24 h). |
| Offline só dinheiro e Pix, sem desconto manual (§2.7) | Baixo: loja que vende fiado sem internet espera a conexão; a dona pode ampliar depois. |
| Pendência de estoque "tudo ou nada" por venda (§2.8) | Médio: enquanto a pendência não é resolvida, os outros itens da venda aparecem com saldo maior do que o real (a pendência mostra quais itens); "baixar agora" pode falhar de novo se outro item acabar no meio tempo. |
| Preço cobrado vence o catálogo (§2.8) | Baixo: venda com preço velho passa; abaixo do limite de desconto ela espera a aprovação de outra pessoa (SEG-13), e a loja que muda preço com o caixa sem internet tem mais itens a conferir. |
| Aparelho sem heartbeat há mais de 5 min bloqueia o fechamento (§2.9) | Médio: fechamento travado quando o tablet foi desligado sem enviar; o gerente força com motivo (registrado). |
| NFC-e emitida depois da sincronização, nunca retroativa (§2.11) | **Alto se a regra fiscal não permitir** a emissão posterior fora de contingência: risco fiscal da empresa que ligar a venda offline — por isso ela nasce desligada e depende da PEND-81. |

## 7. O que depende da dona (e o que muda se a resposta for outra)

| Pendência | Proposta desta ADR | Se a resposta for outra |
|---|---|---|
| **PEND-81** — venda offline antes da F10 | desligada por padrão; a empresa liga com aviso do risco fiscal da NFC-e emitida depois | "proibida até a F10": a chave `offline_sales_enabled` fica travada em `false` (o código da D6 continua, testado, sem uso); "ligada por padrão": só muda o `DEFAULT` numa migração nova — **não recomendado** sem o contador |
| **PEND-82** — provedor de TEF/maquininha | cartão só com TEF quando houver provedor; sem provedor, "Pronto, aguardando credencial" (`409 POS_TEF_NOT_CONNECTED`) e o cartão é só registrado | escolher o provedor muda só o adaptador da porta `CardTerminalProvider` (D4); REQ-F5-059 sai de `BLOCKED_BY_EXTERNAL_DEPENDENCY` |
| **PEND-83** — arquivo/API das adquirentes | conferência de cartão no fechamento é contra o TEF (ou o informado); a liquidação é da conciliação de cartões (D5) com arquivo sintético | cada adquirente real ganha um leitor (D5); o fechamento do turno não muda |
| PEND-87 — ratificar as decisões do plano | esta ADR detalha as decisões 9, 10, 11 e 12 | alterar qualquer uma reabre esta ADR (status volta a "proposto") |

Ligadas: PEND-31 (regras fiscais da F4 que a NFC-e do PDV usa) e PEND-26 a 35 (prova fiscal real) continuam com a dona;
nenhuma bloqueia a F5 em simulação.

## 8. Consequências para as tarefas

- **D1:** além do que o plano lista, cria `pos_sales.change_cents` (com backfill), acrescenta `fechando` ao `CHECK` de
  `pos_cash_registers.status`, usa `status IN ('aberto','fechando')` no índice por terminal, remove os dois índices
  antigos de "um caixa aberto" com o gatilho de preenchimento de `terminal_id`, cria `pos_shift_closing_lines` com
  `closing_seq` e só-inserção, e os tipos de evento da §2.4.
- **D2:** `ShiftService` ganha `startClosing` e `cancelClosing` (estado `fechando`), `acceptDivergence` e `forceClose`;
  turno só em T6 com `FOR UPDATE`, sem estoque (§2.3); reabrir com `pos.approve`.
- **D3:** a chave idempotente é `pos-v2:<deviceId>:<clientSaleId>` (§2.6); o fingerprint segue a §2.6; ordem
  idempotência → T3–T5 (`StockLedgerPort`) → T6 turno `FOR SHARE` → T7 (§2.3); cancelar = `pos.delete`, T1 a venda e o
  dinheiro devolvido no turno atual (T6 `FOR UPDATE`); sem `consumeReservation`; não cria índice único novo; teste
  venda × fechamento.
- **D6:** `pos_offline_sales` com `payload`, `fingerprint`, `conflicts`, `sold_at`, `received_at`, `late_sync`;
  `pos_sales.sold_at`; guarda com heartbeat vencido; `SAVEPOINT` na pendência de estoque.
- **D7:** telas da §2.2, §2.3, §2.9; nada calculado no navegador além do troco exibido.
- **L1:** `terminal_id NOT NULL`, remoção do gatilho de preenchimento, gatilho de dinheiro passa a recusar escrita nas
  colunas antigas, remoção do caminho offline do zustand.

## 9. Histórico

- **14/12 — junção da onda 4 (F5-D3, venda do PDV v2).**
  - **`sale_id` vazio no movimento de estoque da venda.** A venda v2 trava o turno por ÚLTIMO (T6, §2.3); a FK não adiável de
    `inventory_stock_movements.sale_id` para `pos_sales` exigiria a venda gravada ANTES do razão (turno antes do estoque).
    O movimento fica com `sale_id` nulo e o vínculo é pela origem (`origin_kind = 'pdv_venda'`, `origin_id` = id da venda;
    estorno: `pdv_cancelamento`). Custo se errado: relatório que junte movimento e venda pelo `sale_id` não acha as vendas v2 —
    quem lê usa a origem (a conferência e o cancelamento já usam).
  - **Total que não bate na rota antiga.** `POST /api/pos/sales/finalize` passa pelo MESMO núcleo da venda v2; total ou
    subtotal informados que não batem com os itens (além de 1 centavo do arredondamento em reais) → `422
    POS_SALE_TOTAL_MISMATCH`, nada gravado (código novo; antes a rota gravava o total informado sem conferir). Custo: cliente
    antigo que mandava total "ajustado" na mão recebe 422 e precisa mandar o desconto.
  - **Impressão digital na rota antiga** (`pos-sale-legacy:` + JSON canônico): a mesma chave com outro corpo → `409
    POS_IDEMPOTENCY_CONFLICT` (H9). Junção O4: a repetição pela chave devolve a venda gravada ANTES de procurar o caixa aberto
    (comportamento publicado da F2 — o caixa pode ter fechado depois da 1ª tentativa); chave nova sem caixa continua `409
    POS_REGISTER_REQUIRED` (provado no Postgres em `f5-juncao-o4.integration`).
  - **Estorno de outras formas no fechamento (conferido na junção, sem mudança).** O esperado do dinheiro só conta dinheiro
    (inicial, dinheiro entregue, troco, suprimento, sangria e o movimento `cancelamento` do turno); venda mista de um turno
    anterior cancelada no turno atual entra no atual só pelo dinheiro devolvido — o cartão/Pix não muda nenhuma forma do turno
    atual nem o fechamento gravado do anterior (que só se recalcula se for reaberto, e só o último turno do terminal reabre).
  - **NFC-e da venda v2** pela F4 (origem `pdv`, espelho em Vendas sem segunda baixa), provada com o provedor de SIMULAÇÃO dos
    testes da F4; o emissor HTTP do `open_notas_br` (simulador 4680) é coberto pelos contratos da F4, não por esta origem —
    PARCIAL até a J2/F10.
  - **Detector de número de cartão (D4, triagem do FIX-F5-O3c).** Hífens Unicode (U+00AD, U+2010–2015, U+2212) viram o hífen
    comum e NEL (U+0085) e U+180E viram espaço antes da procura, no serviço e no banco (`dz23_private.f5_contains_card_number`,
    migração 20261213000450 corrigida no lugar: nada da F5 publicado); bordas 2220/2221/2720/2721 e o limite aceito
    "13/12/2026 4111 1111 1111 1111" (`cartao: false`) no corpus compartilhado, rodado também no Postgres.
- **14/12 — FIX-F5-O4b (auditoria do FIX-F5-O4).**
  - **Pagamentos da rota antiga contra o total do SERVIDOR** (`fitLegacyPayments`, `POST /api/pos/sales/finalize`; o caminho
    antigo não grava troco). Antes os pagamentos eram conferidos contra o total INFORMADO, que já podia estar 1 centavo longe do
    servidor: a gaveta chegava a ficar 2 centavos abaixo do registrado e a sobra do empate saía também de Pix/cartão. A regra
    exata, com S = total do servidor (meio-par, o que se grava), T = total pela regra da tela antiga (meio para cima por linha,
    `legacyScreenTotals`) e P = Σ pagamentos informados:
    1. P < S − 1 → recusa. P = S − 1 (a folga de sempre) → o centavo que falta entra no ÚLTIMO pagamento que não é dinheiro; só
       dinheiro → no último pagamento.
    2. P > S + máx(1, T − S) → recusa. Senão a sobra (P − S) sai do DINHEIRO, do último pagamento em dinheiro para o primeiro; o
       que o dinheiro não cobre sai do último pagamento (com valor) **só se for 1 centavo**; 2 ou mais → recusa.
    3. Recusa = `POS_PAYMENTS_MISMATCH` no núcleo, respondido pela rota antiga com o código que ela publicou (R-F5-14): `409
       POS_FINANCE_ALLOCATION_MISMATCH`, nada gravado. Forma que zera sai da lista; venda, pagamentos gravados, caixa e título
       do financeiro = S.
    Custo: venda da tela antiga com 2+ linhas empatadas paga só em Pix/cartão é recusada (a pessoa refaz com parte em
    dinheiro, ou na tela nova, que usa a prévia do servidor — a D6/D7 tira o cálculo da tela e o ajuste deixa de existir).
  - **Lista da rota antiga com teto** (`GET /api/pos/sales` → `SaleV2Service.listAll`): no máximo `LIST_ALL_MAX` (100 000,
    opção `listAllMax` do serviço) vendas, lidas em páginas de 1 000; passou → `422 POS_SALE_LIST_TOO_LARGE` com a próxima
    ação (a lista paginada `GET /api/pos/v2/sales`, por cursor ou turno). Nunca a lista cortada calada, nunca a empresa inteira
    na memória da API.
  - **Detector de cartão:** "13/12/2026 3526 1211 2223 3300" (só os 4 primeiros grupos de uma chave de NF-e depois de uma data)
    é `cartao: true` no corpus — falso positivo aceito por desenho (sem o resto da chave é indistinguível de um cartão; prefere-se
    recusar a gravar um número de cartão), igual no serviço e no banco. O limite "13/12/2026 4111 1111 1111 1111" citado acima
    já é `cartao: true` desde o FIX-F5-O4 (M2).
- **18/12 — junção da onda 5 (F5-D5, conciliação de cartões; pendências do PDV).**
  - **D5 (conciliação de cartões).** Arquivo do adquirente (layout SINTÉTICO; adquirente real: PEND-83) casado com a cobrança
    da maquininha (NSU + autorização) ou por dia/forma/parcelas/valor com UMA candidata. O PDV (F3-C2) já lança o cartão PAGO na
    conta de cartões no dia da venda; confirmar a liquidação casada (prévia + `previewHash`) lança a **taxa** (registrado − líquido:
    MDR, antecipação e o centavo da rota antiga) como **título a pagar** de origem `pdv`, categoria `tarifas`, baixado na conta de
    cartões, e faz a **transferência** do líquido da conta de cartões para a conta do depósito. O título da venda continua com UMA
    baixa (nunca uma segunda baixa do mesmo dinheiro); uma vez por casamento (trava + chaves determinísticas); desfazer estorna
    os dois (baixa já conciliada no extrato → 409). Custo: na conciliação bancária da F3 o depósito aparece como transferência,
    não como baixa.
  - **UUID nunca é cartão** (intermitente da D4, junção O5). O miolo de um UUID aleatório (`carrinho-…-<uuid>`) formava, em
    ~0,017 % dos casos, um 4-4-4-4 com Luhn válido e o carrinho era recusado como "número de cartão". Agora todo UUID (hexadecimal
    8-4-4-4-12, sem hexadecimal colado) vira uma letra antes da procura, no serviço e no banco (`dz23_private.f5_contains_card_number`,
    migração 20261213000450 corrigida no lugar, como na junção O4); o corpus compartilhado ganhou UUIDs (inclusive só de dígitos
    e em maiúsculas) e o cartão ao lado de um UUID continua cartão. Custo se errado: um cartão escrito exatamente no formato de
    um UUID (8-4-4-4-12 hexadecimal) passaria — formato que nenhum leitor de cartão produz.
  - **Rota antiga: texto do troco** (`POS_FINANCE_ALLOCATION_MISMATCH`). O texto do empate de peso ("A venda é R$ X…") só quando a
    tela arredondou para cima (T > S) e o pago não passa de T; dinheiro a mais (sem empate, ou acima da tela) volta ao **texto do
    troco** ("no caixa antigo o troco não é lançado"). `fitLegacyPayments` tem saída única: a forma que zera sai da lista também
    no ramo de 1 centavo abaixo.
- **25/12 — SEG-13 (alçada na venda sem internet).** O servidor passou a consultar o limite de desconto na sincronização: a venda abaixo
  dele entra e espera a decisão de outra pessoa com `sales.approve` (§2.8). Migração 20261229000210. A venda offline continua
  desligada por padrão.
