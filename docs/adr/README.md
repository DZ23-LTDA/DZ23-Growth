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

Base de leitura de todas: branch `dz23/f3-financeiro-bancos-cobranca`, HEAD `89ae438c`. Os arquivos que a F3-FIX5
alterava sem commit foram lidos pelo HEAD (`git show HEAD:<arquivo>`). Durante a F3-PRE a FIX5 foi commitada
(`7befa143`); as linhas citadas desses arquivos foram reconferidas em `7befa143` e não mudaram.
