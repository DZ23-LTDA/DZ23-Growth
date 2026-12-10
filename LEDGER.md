# LEDGER operacional do DZ23 (Plano Mestre V3.1 §18.1)

Fonte do **estado operacional** por fase, onda e tarefa. O Plano Mestre e o GOAL são a fonte de regra; este arquivo
não muda decisão. Detalhe tarefa a tarefa (rulings, junções, pendências) continua nos ledgers SDD de cada fase em
`.superpowers/sdd/<data>-<fase>/progress.md`; evidências em `D:\IA-Workspace\DZ23\evidencias\FNN\`; pareceres em
`D:\IA-Workspace\DZ23\evidencias\auditorias\`.

- **Criado em:** 09/12/2026 (F3-PRE), por leitura do Git, do ledger SDD da F3, das evidências e do GitHub (somente
  leitura).
- **Checkout:** `D:\IA-Workspace\DZ23\dz23-ia` · branch `dz23/f3-financeiro-bancos-cobranca` · HEAD `89ae438c` no início
  da F3-PRE; a F3-FIX5 foi commitada durante a tarefa (`7befa143`). Ledger SDD lido até a linha 168.
- **Repositório oficial:** `DZ23-LTDA/DZ23-Growth` (público). Ramos remotos: `main`, `ci/f1-verificacao`. Tags:
  `fase-0`, `fase-1`, `fase-2`. O `origin` local aponta para o repositório antigo (`LMPrado-DZ23/dz23-ia`); a publicação
  é por retrato (`git commit-tree` da árvore validada, GOAL §33).
- **Estados:** `PASS`, `PARTIAL`, `NOT_TESTED`, `BLOCKED`, `BLOCKED_BY_EXTERNAL_DEPENDENCY`, `STALE`; gate:
  `ABERTO`, `FECHADO`, `PUBLICADA`.
- **Atualizar** a cada handoff, commit relevante e gate (Plano §18.1).

## 1. Fases

| Fase | Status | Branch local / SHA final | Publicação no DZ23-Growth | CI | Auditoria | Evidência / relatório | Pendências herdadas |
|---|---|---|---|---|---|---|---|
| F0 — Base limpa | **PUBLICADA** | (pacote de `671dd568`, commit único `94aa851`) | tag `fase-0` | — (não registrado neste ledger) | dupla Codex + DeepSeek flash (F0-G3: sem achado bloqueante) | `evidencias/F00/RELATORIO.md`; `.superpowers/sdd/2026-11-27-F0-base-limpa/progress.md` | 19 migrações sem `down/` (F3-DOWNS); BAIXOs no backlog F8 |
| F1 — Nova experiência | **PUBLICADA** | `dz23/f1-nova-experiencia` @ `0114489c` (FIX19) | `main` `a92d9cac`, tag `fase-1` | 46725822368 success (`a92d9cac`) | dupla por onda/FIX; FIX19: 0 CRÍTICO/ALTO | `evidencias/F01/RELATORIO.md`; ledger SDD F1 | `planos/F2-backlog-herdado-F1.md` |
| F2 — Cadastros e vendas | **PUBLICADA** | `dz23/f2-cadastros-vendas` @ `f08fbce1` | `main` `57571767` (CI 46987830496 **failure**), corrigido em `main` `10b523d7` (CI 46990405222 success, teste do onboarding estável); tag `fase-2` | ver coluna anterior | dupla; FIX19: 0 CRÍTICO/ALTO | `evidencias/F02/RELATORIO.md`; ledger SDD F2 | itens da F2 que caem na F3 (plano F3, "Backlog herdado") |
| **F3 — Financeiro, bancos, cobrança** | **PUBLICADA** | `dz23/f3-financeiro-bancos-cobranca` @ `f3d91bf7` | `main` `e475ea1b` (CI 48443897432 success), tag `fase-3` | retrato 48441301373 success | dupla Codex + DeepSeek flash por lote; FIX16 e lote 21 sem bloqueio; Qwen sem cota (PEND-09) | `evidencias/F03/RELATORIO.md`; `requirements/F3.yaml` (29 PASS / 19 PARTIAL / 3 BLOCKED / 0 FAIL) | §3 abaixo; credenciais e decisões da dona |
| **F4 — Fiscal, notas e Reforma** | **EM ANDAMENTO** (onda 0: A1, A2, A4, A5, K1) | `dz23/f4-fiscal-notas-reforma` @ `f3d91bf7` (base = HEAD final da F3, publicada como `main` `e475ea1b` + tag `fase-3`) | a publicar por retrato no ramo de fase `dz23/f4-fiscal-notas-reforma` do DZ23-Growth (o primeiro com pai = último retrato da F3, GOAL §33 item 2); fim de fase = retrato de merge em `main` + tag `fase-4` | ainda sem retrato | Codex + DeepSeek flash por onda; Qwen tenta em todo lote | `evidencias/F04/*`; `requirements/F4.yaml` (50 requisitos: 48 NOT_TESTED, 2 BLOCKED_BY_EXTERNAL_DEPENDENCY); `planos/2026-12-10-F4-fiscal-notas-reforma.md` | PEND-26 a PEND-35 (credenciais, certificado, municípios, validação contábil) e as herdadas da F3 (PEND-01/06/07/09/10/12/13/22–25) |
| F5–F11 | NÃO INICIADAS | — | — | — | — | — | — |

## 2. F3 — ondas e correções

Plano: `D:\IA-Workspace\DZ23\planos\2026-12-03-F3-financeiro-bancos-cobranca.md`. Ledger SDD:
`.superpowers/sdd/2026-12-03-F3-financeiro-bancos-cobranca/progress.md` (linhas citadas como `progress.md:N`).

| Onda / lote | Tarefas | Commit local | Retrato → CI | Auditoria Codex | Auditoria DeepSeek flash | Gate | Observações |
|---|---|---|---|---|---|---|---|
| Onda 0 | A1, A2, K1, H3, F2 | `b0cc7c2e` | `53089d58` → 47001297165 success | `2026-12-03-F3-onda0-codex.md`: 0 CRÍTICO/ALTO; 1 MÉDIO → E3; 6 BAIXO → backlog | `2026-12-03-00-12…00-40-F3-onda0-*-deepseek.md`: 0 confirmado (7 ALTO do modelo: 6 FP, 1 rebaixado) | FECHADO | `progress.md:13-22` |
| Onda 1 | B1, D2, E2, E3, E4 | `eda026a7` + fix `bdeaee47` | `a7995303` → 47011363139 **failure** (escopo "asaas", lint, CodeQL) → `f1695603` → 47012887784 success | `2026-12-03-F3-onda1-codex.md`: **1 ALTO** (payBoleto acima do aprovado) → FIX1 | `2026-12-03-01-26…02-06-F3-onda1-*-deepseek.md`: 2 ALTO = os da FIX1 | FECHADO após FIX1 | `progress.md:31-42` |
| Onda 2 + FIX1 | B2, B4, D1, F1, FIX1 | `a91e5f29` | `a8f23242` → 47026974519 success | `2026-12-03-F3-onda2-codex.md`: 0 CRÍTICO/ALTO (3 ALTO → MÉDIO), 6 MÉDIO, 3 BAIXO | `2026-12-03-03-22…04-06-F3o2-*-deepseek.md`: 0 confirmado (29 ALTO do modelo: 24 FP, 5 parciais) | FECHADO | `progress.md:49-62` |
| Onda 3 | B3, D3, E1 | `26fe697e` + fix `72850f95` | `44122c06` → 47048881049 **failure** (CodeQL) → `9c4282b7` → 47053376067 success | `2026-12-03-F3-onda3-codex.md`: **1 ALTO** (cobrança dupla no Asaas) → FIX2 | `2026-12-03-06-18…06-49-F3-onda3-*-deepseek.md`: 0 confirmado; 1 MÉDIO → FIX2 | FECHADO após FIX2 | `progress.md:70-77` |
| Onda 4 + FIX2 | B5, B6, B7, C1, C2, FIX2 | `358e4604` | `d5b9748b` → 47083104820 success | `2026-12-03-F3-onda4-codex.md`: 0 CRÍTICO/ALTO; 5 MÉDIO → FIX3 | `2026-12-03-10-09…11-46-F3o4-*-deepseek.md` | FECHADO | `progress.md:95-111` |
| Onda 5 | C3, C7, B8, D4, E5, E6, E8 | `fab5f296` | `463f46f9` → 47102793879 success | `2026-12-08-F3-onda5-codex-fatias.md`: 23 achados, 0 CRÍTICO/ALTO; MÉDIOs → FIX4 | `2026-12-08-20-13…21-48-F3o5-*-deepseek.md`: **BLOQUEIA — 1 ALTO** (`imports/import.backend.ts:146`, regexp `\s+` vira `s+` no SQL) + MÉDIOs → FIX6 | **ABERTO** (espera FIX6) | parecer Codex do clone C: descartado (raso), refeito em fatias (`progress.md:126-127`, `:144-145`, `:166-167`) |
| Onda 6 + FIX3 | C4, D5, D6, E7, H1, FIX3 | `f2b4884a` | `1ddfc0c1` → 48150966403 **failure** (CodeQL regex; integração F1 fix14) → corrigido na FIX4 | `2026-12-08-F3-onda6-codex-fatias.md`: 0 CRÍTICO/ALTO; BAIXOs → FIX5 | `2026-12-08-20-16…21-11-F3o6-*-deepseek.md`: **BLOQUEIA — 1 ALTO** (regra de conciliação global por perfil restrito) + 1 MÉDIO (opt-out SMS/WA) → FIX5. Qwen (complementar): **1 ALTO** (`dunning/templates.ts:80` não tira CNPJ alfanumérico do SMS) → FIX6 | **ABERTO** (espera FIX5 auditada e FIX6) | `progress.md:150-159`, `:164-165` |
| FIX4 | 9 MÉDIOs da onda 5 + 2 falhas do CI da onda 6 | `89ae438c` | `d7e8c035` → 48162080789 **success** | sem parecer próprio | idem | ABERTO | migração `001750`; `evidencias/F03/FIX4/` |
| **FIX5** | ALTO da regra global, opt-out SMS/WA, 10 BAIXOs (12 itens) | `7befa143` (commitada durante a F3-PRE) | `49da0309` → 48170843486 **VERDE** | Codex: não bloqueia | DeepSeek: não bloqueia; Qwen pendente | CI VERDE; falta Qwen (+ confirmar rebaixamento do CRÍTICO de pagamento duplicado) | `evidencias/F03/FIX5/README.md`: test:rapido 7003 verdes, 31 integrações 276/276, raiz 2514, tsgo ok; sem migração nova |

Revisores: as ondas 0–6 tiveram Codex + DeepSeek flash. O Qwen estava sem cota e voltou em 08/12 21:52 (teste
`evidencias/auditorias/2026-12-08-21-52-teste-cota-qwen-qwen.md`); a complementar Qwen começou pela onda 6
(`progress.md:164-165`). Pelo GOAL §33 a auditoria complementar das ondas 0–5 é **obrigatória antes do merge em
`main`** (PEND-09).

## 3. F3 — próximas tarefas (ordem proposta)

Regra do adendo do GOAL §33: os pré-requisitos (ADR de dinheiro e datas, `AccountingEvent`, matriz de guarda, LEDGER,
PENDÊNCIAS, RTM, required-checks, plano de `down/`) vêm **antes das telas** (ondas 7–8).

| # | Tarefa | O quê | Depende de | Owner proposto | Estado | Referência |
|---|---|---|---|---|---|---|
| 0 | F3-FIX5 (fechamento) | CI 48170843486 + auditoria do lote FIX4+FIX5 | — | coordenador | COMMITADA, CI VERDE; auditoria Qwen pendente | `evidencias/F03/FIX5/README.md` |
| 0b | **F3-FIX6** | 2 ALTOs abertos (Qwen onda 6: CNPJ no SMS; DeepSeek onda 5: regexp da importação) + MÉDIOs da onda 5 | — | Claude Opus | A ABRIR (bloqueia o gate das ondas 5 e 6) | `progress.md:164-167` |
| — | ADM-SEP (fora da F3) | separação dos papéis de plataforma e do Admin Master (pedido da dona 08/12) | — | outro subagente Claude (Opus) | EM ANDAMENTO | `progress.md:168` |
| 1 | **F3-PRE** | este pacote de documentação | — | subagente Claude (esta tarefa) | **ENTREGUE, sem commit** | `evidencias/F03/PRE/README.md` |
| 2 | **F3-AE** | `AccountingEvent` + outbox, migração `20261203001770`, backfill, testes | FIX5 (feita) e FIX6 | Claude Opus | NOT_READY até a FIX6 (mesmo `batches.service.ts`) | `docs/adr/ADR-0003-accounting-event.md` §5 |
| 3 | **F3-DOWNS** | `down/` das 19 migrações da F0 + teste de cobertura + ciclo up→down→up | PEND-11 (só itens 1 e 2) | Claude Opus (paralelo à F3-AE com `evidencias/LOCKS.json`) | PRONTA (exceto baseline/C4) | `docs/database/plano-downs-f0.md` §4 |
| 4 | **F3-GUARDA** | política de guarda por classe, versionada; troca do "5 anos para tudo" na H1 | F3-AE (ordem de migração); valores dependem de PEND-07 | Claude Opus | NOT_READY | `docs/security/matriz-de-guarda.md` §4 |
| 5 | F3-ARRED | NBR 5891 no empate + ordem de imputação + `bigintTextToCents` | PEND-12, PEND-13 | Claude Opus | NOT_READY (decisão) | ADR-0001 L-01, L-02, L-05 |
| 6 | F3-FUSO | fuso por empresa (depois estabelecimento) | — | Claude Opus | PRONTA para planejar | ADR-0002 D-01 |
| 7 | F3-TARIFA | tarifa do provedor como fato próprio | F3-AE | Claude Opus | NOT_READY | ADR-0001 L-10 |
| 8 | F3-PDF | extrato em PDF com extração e conferência (GOAL §9) | decisão de escopo (plano F3 adiou para F7) — PEND-18 | a definir | NOT_READY | RTM REQ-F3-012 |
| 9 | CI-NOMES | `name:` estável no job da matriz `container-scan` (para virar check obrigatório) | — | especialista-github (diagnóstico) + coordenador | PRONTA | `docs/quality/required-checks.yml` |
| 10 | Onda 7 | I1 títulos, I2 contas/saldos, I3 conciliação, I4 cobranças/página pública/régua, I5 fluxo e DRE | 1–4 | Claude Sonnet (telas) | FEITA (lotes 13–15, CI verde) | plano F3 §Parte I |
| 11 | Onda 8 | I6 lotes/DDA, I7 configurações, I8 início/busca, H2 matriz de acesso | onda 7 | Sonnet (telas) / Opus (H2) | FEITA em 09/12 (I6+I7+I8+H2+FIX11), commit da onda 8; auditoria tripla a seguir | `evidencias/F03/FIX11/README.md` |
| 12 | Onda 9 | C5 corte do legado no backend (migração `001800`), C6 corte no front | ondas 7–8 | Opus / Sonnet | FEITA em 09/12 (C5 migração 001900 + C6), commit da onda 9 | `evidencias/F03/C5/README.md`, `evidencias/F03/C6/README.md` |
| 13 | Onda 10 | J1 virada de fase (`CURRENT_PHASE = F3`) | tudo | coordenador | FEITA em 09/12 (commit 7ce381be; menu por ramo, N I, missões; e2e menu/a11y/responsive verdes); auditoria do lote 18 a seguir | `evidencias/F03/J1/README.md` |
| 14 | Onda 11 | J2 critério de pronto em navegador real | J1 | Opus + coordenador | FEITA em 09/12 (6 roteiros, 14/14 em chromium e celular 390 px; 4 defeitos de app corrigidos com TDD) | `evidencias/F03/J2/README.md` |
| 14a | FIX15 | Ruling 09/12 (coordenador, autonomia): (1) contrato com mandato Pix Automático ativo gera o título com pelo menos 10 dias de antecedência (só a data de criação muda; competência e vencimento iguais) — senão o agendamento nunca dispara para contrato feito pela tela; (2) aviso do legado na Importação conta só o que não veio, separado de "vieram, mas confira". Custo se errado: título visível 10 dias antes do que o dono esperava | J2 | Opus | FEITA em 09/12 (671cb8a3; e2e:f3 14/14 de novo; auditoria do lote 20 a seguir) | `evidencias/F03/FIX15/README.md` |
| 14b | FIX16 | Revisão do branch (J3 passo 4): A1 agendado no parceiro travado e cancelável pela tela; A2 aviso de pagamento no fuso da empresa; M1 conciliação recusa parcela de lote vivo; M2 estorno de baixa conciliada recusado. Lote 21 (DeepSeek MÉDIO): cancelamento só vale com `CANCELLED` do parceiro | J3 passo 4 | Opus + coordenador | FEITA em 09/12 (6750cc66; auditoria Codex + DeepSeek do lote 21 sem bloqueio) | `../evidencias/F03/FIX16/README.md` |
| 15 | Onda 12 | J3 gates, relatório, auditoria tripla/complementar, publicação (retrato em `main` + tag `fase-3`) | J2, PEND-09 | coordenador | FEITA em 09/12 (gates repetidos no HEAD 842214e3: backend 7.581, front 3.522, backend:validate, e2e:f3 14/14; relatório e RTM 29 PASS / 19 PARTIAL / 3 BLOCKED / 0 FAIL; Qwen sem cota, PEND-09 segue); publicação main + tag fase-3 | `../evidencias/F03/RELATORIO.md`; GOAL §33 |
| — | F3-EXPURGO | eliminação ao fim da guarda (irreversível) | F3-GUARDA + validação jurídica + aprovação da dona | a definir | NOT_READY | matriz de guarda §4 item 6 |

## 4. Bloqueios e riscos abertos da F3 (resumo)

| Item | Severidade | Estado | Onde |
|---|---|---|---|
| ALTO da regra de conciliação global (DeepSeek onda 6) | ALTO | corrigido na FIX5 (`7befa143`), **sem CI concluído nem auditoria** | `evidencias/F03/FIX5/README.md` item 1 |
| ALTO CNPJ alfanumérico no SMS da régua (Qwen onda 6) | ALTO | aberto → F3-FIX6 | `progress.md:165` |
| ALTO regexp da importação financeira (DeepSeek onda 5) | ALTO | aberto → F3-FIX6 | `progress.md:166` |
| `AccountingEvent` inexistente (pré-requisito de regra 8) | ALTO | F3-AE | RTM REQ-F3-039 |
| Extrato em PDF fora do plano F3 (GOAL §9 exige) | ALTO | decisão PEND-18 | RTM REQ-F3-012 |
| Guarda genérica de 5 anos e sem eliminação ao fim | MÉDIO (legal) | F3-GUARDA / F3-EXPURGO | matriz de guarda |
| Arredondamento fora da NBR 5891 | MÉDIO | F3-ARRED | ADR-0001 L-01 |
| Fuso fixo, sem estabelecimento | MÉDIO | F3-FUSO; ADR de estabelecimento na F4 | ADR-0002 D-01, D-02 |
| 19 migrações da F0 sem `down/` | MÉDIO | F3-DOWNS | plano de downs |
| Proteção de `main` não verificável (404) | a confirmar (ALTO se ausente) | PEND-10 | `docs/quality/required-checks.yml` |
| Qwen: ondas 0–5 sem parecer Qwen | — | complementar obrigatória antes do merge em `main` | PEND-09 |
| Parceiro regulado e credenciais | — | BLOCKED_BY_EXTERNAL_DEPENDENCY | PEND-01, PEND-06 |

## 5. Histórico deste ledger

| Data | Quem | O quê |
|---|---|---|
| 09/12/2026 | subagente Claude (F3-PRE) | criação a partir do ledger SDD da F3 (`progress.md:1-168`), evidências F00–F03 e leitura do GitHub (`gh run list`, `gh api …/check-runs`, tags) |
| 09/12/2026 | coordenador | onda 8: I6 lotes/DDA, I7 configurações do financeiro, I8 início/busca/missões, H2 matriz de acesso (1.276 combinações), FIX11 (missões, nomes nos lotes, tarifa/líquido/vista nas cobranças, transferências e extrato do razão, menuPinned no /me, migração 001805). Backend 7.546 testes, front 3.429, integrações em série 137/138 (a falha é o caso conhecido dos papéis temporários locais) |
| 09/12/2026 | coordenador | onda 8 auditada (Codex e DeepSeek sem bloqueio; Qwen sem resposta) e corrigida na FIX-TELAS3 (52f0035e, CI verde). Onda 9: C5 (rotas antigas do financeiro → 410, banco recusa gravação, FK composta da venda/contrato, migração 001900) e C6 (front sem o financeiro antigo). Integrações em série 139/140 (falha só dos papéis locais), backend 7.524, front 3.470 |
| 09/12/2026 | subagente Claude (F4-A5) | abertura da F4: linha da F4 em §1, seção "6. F4 — ondas" (ondas 0–13 do plano), `requirements/F4.yaml` (50 requisitos, nenhum PASS), PEND-26 a PEND-35 e `planos/F4-brief-comum.md`. A linha F3 de §1 foi depois corrigida pelo coordenador para PUBLICADA (`main` `e475ea1b` + tag `fase-3`) |

## 6. F4 — ondas

Plano: `D:\IA-Workspace\DZ23\planos\2026-12-10-F4-fiscal-notas-reforma.md` (seção "Ordem e paralelismo"). RTM: `requirements/F4.yaml`. Brief: `D:\IA-Workspace\DZ23\planos\F4-brief-comum.md`. Pendências da dona: PEND-26 a PEND-35 em `PENDENCIAS.md`. Evidências em `D:\IA-Workspace\DZ23\evidencias\F04\<tarefa>\`.

- **Branch:** `dz23/f4-fiscal-notas-reforma`, criado do HEAD final da F3 (`f3d91bf7`). Só o coordenador commita; nada vai para servidor, Supabase Cloud nem DNS.
- **Auditoria por onda:** `auditor-codex` + `auditor-deepseek` (flash; v4-pro vetado) com `node ferramentas/auditor.mjs --provedor todos --base <commit-inicial-da-onda> --rotulo F4-onda<N>`; `auditor-qwen` tenta em todo lote (sem cota comprovada: `BLOCKED_BY_EXTERNAL_DEPENDENCY` aqui, com auditoria complementar obrigatória antes do merge em `main`). CRÍTICO ou ALTO confirmado bloqueia a onda seguinte.
- **Migrações:** faixa `20261210000100` a `20261210001200`, na ordem das ondas; o coordenador junta cada uma em `FORWARD_MIGRATIONS` e na lista de integrações do `ci.yml`.
- **Estados da onda:** `NOT_STARTED`, `EM ANDAMENTO`, `COMMITADA`, `FECHADA` (auditada, CI verde, sem CRÍTICO/ALTO), `BLOCKED`.

| Onda | Tarefas (rodam juntas) | Depende de | Migração | Commit local | Retrato → CI | Auditoria Codex | Auditoria DeepSeek flash | Auditoria Qwen | Gate | Estado e observações |
|---|---|---|---|---|---|---|---|---|---|---|
| **0** | A1 (acesso fiscal, com código e migração) · A2 (ADR-0004 motor bi-temporal) · A4 (ADR-0006 contrato F3↔F4) · A5 (RTM, LEDGER, PENDÊNCIAS, brief) · K1 (fontes oficiais) | — | `000100` (A1) | `cef563bb` (+ `439805ad` correção do ALTO) | `b8a2f0d9` → 48458116213 success | `2026-12-10-02-38-F4-onda0-codex.md`: 1 ALTO confirmado (vendedor via todas as notas: "só os seus" sem filtro nas rotas antigas) → corrigido em `439805ad` (`f4-fiscal-own-only.test.ts` RED→GREEN); 1 MÉDIO rebaixado (down apaga concessões fiscais de perfis próprios: documentado e obrigatório pelo CHECK da F3) | `2026-12-10-02-39-F4-onda0-deepseek.md`: mesmo ALTO; MÉDIOs: LEDGER contraditório (corrigido), helper e2e (verdadeiro depois da correção), recorte do teste de integração (BAIXO); PEND-44 duplicada da PEND-32 (fechada). Migração de subida e presets não cobertos pelo DeepSeek (resposta truncada): cobertos pelo Codex e pela conferência do coordenador | sem cota (PEND-09) | FECHADO | **FECHADA** em 10/12/2026. K1: 170 arquivos oficiais (76,7 MiB) em `evidencias/F04/K1/`; PEND-36 a 47 |
| 1 | A3 (estabelecimentos) · A6 (base compartilhada fiscal) · B1 (importador ampliado) · D1 (porta de provedor v2) | A2 (A3, A6, D1); K1 (B1) | `000200` (A3), `000250` (B1) | `f3391080` | `29d001d8` → 48471118941 success | `2026-12-10-04-19-F4-onda1-codex.md`: 1 MÉDIO falso positivo (open_notas_br é DEC-56) | `2026-12-10-04-20…04-45-F4-onda1-parte1..4-deepseek.md`: 0 CRÍTICO/ALTO confirmados (3 ALTO falsos positivos, 1 rebaixado a MÉDIO); MÉDIOs a corrigir no lote FIX-O1: P1 chave de acesso com CNPJ alfanumérico recusada em `status-mapping.ts`, "só os seus" filtrado depois do limite, recarga /1 apaga `attributes` | sem cota | FECHADO | **FECHADA** em 10/12/2026 (backend 8.025, front 3.523) |
| 2 | B2 (CFOP e CSTs) · B3 (IBGE e LC 116) · B4 (cClassTrib) · B5 (TIPI) · C1 (regras bi-temporais e snapshot) · D2 (Focus NFe) · D3 (`open_notas_br`) | B1, K1 (B2–B5); A2, A6 (C1); D1, A6 (D2, D3) | `000400` (C1) | ver commit da onda 2 | a enviar | a lançar | a lançar | sem cota | ABERTO | **JUNTADA** em 10/12/2026: manifesto `/2` com 15 tabelas (cClassTrib e NBS substituídas pela fonte oficial), simuladores Focus 4670 e NFS-e Nacional 4680 no `env.ts`, migração `000400`. Duas quedas da sessão do coordenador no meio (B2, B4 e C1 retomadas do ponto em que pararam) |
| 3 | B6 (consulta bi-temporal nos lookups) · C2 (perfil fiscal e regras por operação) · D4 (documentos fiscais v2) · D5 (roteador de provedores) · D6 (certificado A1 e segredos) | B1–B5 (B6); C1, A3 (C2); C1, D1, A3, A6 (D4); D2, D3 (D5); A1, A3, D1, D2 (D6) | `000500` (C2), `000550` (D4), `000560` (D6) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 4 | C3 (cálculo ICMS, IPI, PIS/COFINS, ISS) · C4 (IBS/CBS/IS 2026–27) · G1 (arquivo fiscal imutável) | C2, B2, B5 (C3); C2, B4 (C4); D4 (G1) | `000600` (G1) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 5 | C5 (cenários e API de prévia) · E1 (cancelamento) · E2 (CC-e) · E3 (inutilização) · F1 (captura das recebidas) | C3, C4 (C5); D4, G1 (E1, E2); D4 (E3); D2, D4, G1 (F1) | `000700` (E3), `000750` (F1) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 6 | E4 (devolução e complementar) · E5 (contingência e situação incerta) · F2 (manifestação) · H1 (emitir da venda, contrato e PDV) · H3 (`AccountingEvent` fiscal) | C5, E1 (E4); D4, D5 (E5); F1 (F2); C5, D4, A3 (H1); D4, E1 (H3) | `000800` (F2), `000850` (H1), `000900` (H3) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 7 | H2 (emissão automática) · H4 (contrato F3↔F4 implementado) · G2 (envio e exportação) | H1, H3 (H2); A4, H1, H3 (H4); G1 (G2) | `000950` (H4), `001000` (H2), `001100` (G2) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 8 | F3 (recebida → conta a pagar) · I1 (lista de notas) · I2 (detalhe da nota) · I3 (emitir com prévia) · I5 (configurações fiscais) | F2, H4 (F3); D4, E1–E5, G1 (I1, I2); H1, C5 (I3); A3, C2, D6, H2 (I5) | `001175` (F3) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 9 | I4 (notas recebidas) · I6 (Reforma Tributária) · I7 (início, busca, missões, menu por ramo) · H5 (LGPD fiscal e pendências da F3) · H6 (matriz de acesso do fiscal) | F1–F3 (I4); C4, C5, F1 (I6); I1–I5 (I7); A3, G1, F1 (H5); todas as rotas (H6) | `001190` (H5) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 10 | L1 (corte do caminho antigo, CT-e/MDF-e e imposto no navegador) | I1–I7, H1 | `001200` (L1) | — | — | — | — | — | ABERTO | NOT_STARTED |
| 11 | J1 (virada de fase `CURRENT_PHASE = F4`) | tudo | — | — | — | — | — | — | ABERTO | NOT_STARTED |
| 12 | J2 (critério de pronto em navegador real; E2E-05, E2E-06, E2E-19 parte F4) | J1 | — | — | — | — | — | — | ABERTO | NOT_STARTED. Prova real em homologação fica `BLOCKED_BY_EXTERNAL_DEPENDENCY` até PEND-26 a PEND-30 e PEND-35 |
| 13 | J3 (gates, relatório, revisão, auditoria, publicação) | J2 | — | — | — | — | — | — | ABERTO | NOT_STARTED. Publicação = retrato de merge em `main` + tag `fase-4`; auditoria complementar do Qwen se faltou cota |

**Rulings da F4 (coordenador, autonomia; custo se errado entre parênteses):**
- R-F4-01 (onda 0, A1): "só os seus" do vendedor em `fiscal` filtra por `fiscal_documents.created_by` (quem emitiu) até a Parte H ligar a nota ao dono da venda; enquanto isso o vendedor não vê nota nenhuma (falha fechada; vendedor sem as notas das próprias vendas até a H1/H6).
- R-F4-02 (onda 0, A4/ADR-0006): três correções do plano para H3/H4 — `retencao` entra no razão em competência; "baixa a menor deixa divergente" vale só para baixa que encerra a parcela (parcial fica `pendente`); `SETTLEMENT_SOURCES` está em `ledger.types.ts:22` (H3/H4 seguem a ADR, não o texto do plano).
- R-F4-03 (onda 0, ADR-0006): crédito de devolução vira título a pagar ao cliente, não "pagamento sem título" (muda só a parte de devolução da H4 se a dona preferir outro modelo).
- R-F4-04 (onda 1, D1): NF-e/NFC-e só "autorizada" com protocolo de 15 dígitos; NFS-e com número + código de verificação; cancelada só com protocolo do evento; duplicidade 204/539 vira `situacao_incerta` (nota travada em incerteza quando o provedor não manda protocolo; D2 precisa consultar com `completa=1`).
- R-F4-05 (onda 1, A6): chave de acesso já aceita CNPJ alfanumérico pela NT Conjunta 2025.001 §5 (voltar a só números é trocar uma expressão).
- R-F4-06 (onda 1, A3): filial com a mesma raiz de CNPJ da matriz; trava do CNPJ conta notas antigas da empresa como da matriz até a D4 (grupo com raízes diferentes vira empresas separadas).
- R-F4-07 (onda 1, B1): `attributes` em JSON canônico até 4 KB no importador (8 KB no banco); `parent_code` sem chave estrangeira por causa da vigência própria do pai.
- R-F4-08 (onda 1, coordenador): teste `SettleDialog` fixa o relógio em 20/12/2026 (dependia de "hoje" ≠ 10/12/2026; sem efeito no produto).

Caminho crítico: A2 → A6 → C1 → C2 → C3/C4 → C5 → H1 → H2/H4 → I3 → L1 → J1 → J2 → J3. A trilha de provedores (D1 → D2/D3 → D4/D5 → E* → F*) corre em paralelo desde a onda 1; a de tabelas (K1 → B1 → B2–B5 → B6) desde a onda 0.
