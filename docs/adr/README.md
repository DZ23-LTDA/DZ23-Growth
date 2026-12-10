# Registros de decisão de arquitetura (ADR)

Pasta criada na F3-PRE (09/12/2026). Antes dela o repositório não tinha pasta de ADR
(`docs/architecture/` só tinha `ADMIN_MASTER_ARCHITECTURE.md`). O Plano Mestre V3.1 §18.25 recomenda `ADRs/`;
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

Base de leitura de todas: branch `dz23/f3-financeiro-bancos-cobranca`, HEAD `89ae438c`. Os arquivos que a F3-FIX5
alterava sem commit foram lidos pelo HEAD (`git show HEAD:<arquivo>`). Durante a F3-PRE a FIX5 foi commitada
(`7befa143`); as linhas citadas desses arquivos foram reconferidas em `7befa143` e não mudaram.

ADRs da F4 (0004 em diante): base de leitura no branch `dz23/f4-fiscal-notas-reforma`, HEAD `f3d91bf7` (último commit da
F3). Valores de alíquota nos exemplos são sintéticos; regra legal sem ato e artigo conferidos fica "a confirmar na fonte
oficial (K1)".
