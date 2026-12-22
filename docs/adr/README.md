# Registros de decisão de arquitetura (ADR)

Pasta criada na F3-PRE (09/12/2026). O Plano Mestre V3.1 §18.25 recomenda `ADRs/`;
o pedido da F3-PRE manda gravar em `docs/`. Por isso o padrão fica: `docs/adr/ADR-NNNN-<assunto>.md`, numeração
crescente e sem reaproveitar números.

Cada ADR traz: status, contexto, decisão, o que o código faz hoje (com `arquivo:linha` no SHA citado), conformidade
ou divergência com a norma, lacunas com severidade (CRÍTICO, ALTO, MÉDIO, BAIXO, INFORMATIVO, GOAL §32 item 2) e
tarefas derivadas.

| ADR | Assunto | Status |
|---|---|---|
| [ADR-0001](ADR-0001-dinheiro.md) | Representação de dinheiro, escala, arredondamento e resíduo | aceito: formaliza o implementado, com lacunas |
| [ADR-0002](ADR-0002-datas.md) | Evento em UTC, data de negócio, competência, vencimento e fuso | aceito: formaliza o implementado, com lacunas |
| [ADR-0003](ADR-0003-accounting-event.md) | Contrato `AccountingEvent` e outbox contábil da F3 | proposto: implementação na tarefa F3-AE |
| [ADR-0004](ADR-0004-motor-tributario-bitemporal.md) | Motor tributário versionado e bi-temporal, escala de alíquota (ppm) e arredondamento fiscal | proposto (F4-A2): implementação nas tarefas A6, C1, C3, C4 e C5 da F4 |
| [ADR-0005](ADR-0005-estabelecimento.md) | Estabelecimento (filial) com CNPJ alfanumérico, IE, IM, município e fuso | proposto (F4-A3): implementado na própria A3 (migração `20261210000200`) |
| [ADR-0006](ADR-0006-contrato-f3-f4-fiscal-financeiro.md) | Contrato F3↔F4: retenções, liquidação, devolução e split payment | proposto (F4-A4): implementação nas tarefas H3 e H4 da F4 |
| [ADR-0007](ADR-0007-estoque-e-custo.md) | Estoque e custo: razão único, quantidade em milésimos, custo médio por valor total, devolução, depósito, lote, ordem de travas e conferência | aceito (R-J3-01, 21/12/2026; proposto em F5-A2): implementação nas tarefas A5, B1–B8, C2–C5, D3, E3 e H1 da F5 |
| [ADR-0008](ADR-0008-pdv-turno-offline-sincronizacao.md) | PDV: terminal, turno, centavos, fechamento por forma com trava, reabertura aprovada, venda offline e sincronização idempotente (Plano §18.18) | aceito (R-J3-01, 21/12/2026; proposto em F5-A3): implementação nas tarefas D1, D2, D3, D4, D6, D7 e L1 da F5 |
| [ADR-0009](ADR-0009-relatorios-e-bi.md) | Relatórios e BI: fonte única por adaptadores, catálogo de métricas, semântica (GOAL §9), períodos e comparação, envelope com conferência, escopo de acesso, construtor, exportação, envio agendado e desempenho | proposto (F6-A2): implementação nas tarefas A1, A3, A5, B1–B3, C1–C6, D1, D2, E1, E2, H1–H3, I1, I2, F1–F3 e L1 da F6; aceita depois da auditoria da onda da C6 e do CI |
| [ADR-0010](ADR-0010-atendimento-sofia-e-acoes.md) | Atendimento, Sofia e ações: caixa única, vínculo com o cadastro, política de mensagens e Evolution, ferramentas de negócio únicas, número só por marcador, leitura de e-mail e documentos, ações com prévia e aprovação só por pessoa | proposto (F7-A0): implementação nas tarefas A1–A4, B1, B2, B6, C1, C4, C5, D3, D4, E1, E3, E4, E6, F1 e F3 da F7; aceita na H1 |
| [ADR-0011](ADR-0011-oauth-api-mcp-e-lojas.md) | OAuth, API pública, MCP e lojas: servidor OAuth próprio com token opaco, acesso delegado, chave de API, webhooks de saída, pedido de loja, estoque publicado, repasse e limites | proposto (F7-A0): implementação nas tarefas A5, A6, B3–B5, C2, C3, C6, D1, D2, D5, D6, E2, E5, F2, F4 e G2 da F7; aceita na H1 |

Base de leitura de todas: branch `dz23/f3-financeiro-bancos-cobranca`, HEAD `89ae438c`. Os arquivos que a F3-FIX5
alterava sem commit foram lidos pelo HEAD (`git show HEAD:<arquivo>`). Durante a F3-PRE a FIX5 foi commitada
(`7befa143`); as linhas citadas desses arquivos foram reconferidas em `7befa143` e não mudaram.

ADRs da F4 (0004 em diante): base de leitura no branch `dz23/f4-fiscal-notas-reforma`, HEAD `f3d91bf7` (último commit da
F3). Valores de alíquota nos exemplos são sintéticos; regra legal sem ato e artigo conferidos fica "a confirmar na fonte
oficial (K1)".

ADRs da F5 (0007 em diante): base de leitura no branch `dz23/f5-compras-estoque-pdv-os`, HEAD `218b3349` (último commit da
F4). A ordem de travas T1…T7 da ADR-0007 vale para toda a F5; a ADR-0008 a segue (turno do PDV em T6, por último).

ADR da F6 (0009): base de leitura no branch `dz23/f6-relatorios-bi`, HEAD `0d298c7a1`. A ADR-0009 não decide nada por
conta própria: ela registra o plano da F6 mais as decisões do coordenador R-F6-02 a R-F6-06 (LEDGER), citadas na §6 dela.
Onde o plano e a ADR divergirem, valem as decisões registradas do coordenador citadas na ADR; as lacunas que o plano deixou
abertas estão na §6.
