# Runbook de reindexação da memória vetorial — DZ23 principal

Estado: **READY**. Data: 2026-08-27.

## Premissa que governa tudo

O Qdrant é **dado derivado**. Nada nele é fonte de verdade. Toda coleção pode ser
destruída e reconstruída *desde que exista fonte em Postgres*. Este runbook separa
com precisão o que é reconstruível do que não é.

## Inventário verificado em produção (2026-08-27)

| Coleção | Pontos | Dimensão | Distância | Fonte em Postgres |
|---|---|---|---|---|
| `dz23_cff39d4f…_support` | 6 | 1536 | Cosine | `workspace_records` (`resource='knowledge'`, 7 linhas) |
| `dz23_cff39d4f…_conversations` | 0 | 1536 | Cosine | **não existe** |
| `dz23_4662cdd7…_conversations` | 0 | 1536 | Cosine | **não existe** |
| `dz23_4a318887…_conversations` | 0 | 1536 | Cosine | **não existe** |
| `dz23_8ba3b726…_conversations` | 0 | 1536 | Cosine | **não existe** |
| `dz23_test_collection` | 1 | 4 | Cosine | resíduo externo — ver adiante |

Todas as coleções de produto são 1536/Cosine, compatíveis com
`text-embedding-3-small`. Não há mistura silenciosa de dimensões: o Qdrant fixa a
dimensão por coleção e recusa vetor de tamanho diferente na escrita.

## O que É reconstruível

`resource='knowledge'` em `workspace_records` guarda o conteúdo na coluna `data`.
Reindexar é reler essas linhas e reindexar documento a documento.

    -- confira o alvo antes de qualquer escrita
    select id, tenant_id, company_id, length(data::text)
      from workspace_records
     where resource = 'knowledge' and deleted_at is null
     order by updated_at desc;

Procedimento:

1. Anote a contagem atual de pontos da coleção alvo.
2. Reindexe pela rota interna de indexação, um documento por chamada, em
   ambiente não-produtivo primeiro. As rotas internas estão **desligadas em
   produção** (`shouldRegisterInternalRoutes()` devolve `false` quando
   `NODE_ENV === 'production'`), então em produção a reindexação roda pelo
   caminho normal da aplicação, não por rota interna.
3. Confira que a contagem final é igual ao número de linhas reindexadas.
4. Confira que o payload de cada ponto traz `embeddingProvider`,
   `embeddingModel` e `embeddingDimensions`. Ponto sem esses campos foi escrito
   por versão anterior ao carimbo de origem e deve ser reescrito.

## O que NÃO é reconstruível — e por quê

**As memórias de conversa de 2026-07-09 a 2026-08-25 estão perdidas em definitivo.**

Isso não é hipótese. A tabela `sofia_conversation_log` tem 945 linhas e nenhuma
coluna de conteúdo: guarda `message_id`, `direction`, `message_type`, `intent`,
`confidence`, `raw_event_hash` e contadores de token. As tabelas de webhook
guardam `payload_hash`, nunca o payload. O texto das mensagens nunca foi
persistido em Postgres — por minimização deliberada de dados.

O único destino do texto era o Qdrant, e a escrita falhava. Registro de
auditoria: 426 indexações pedidas, **416 falharam** com `AI_MEMORY_INDEX_FAILED`,
10 gravaram. Não existe fonte para reproduzir as 416.

A correção do identificador de ponto interrompe a perda daqui para a frente. Ela
**não recupera** o período anterior, e nenhum runbook pode.

## Resíduo externo: `dz23_test_collection`

1 ponto, dimensão 4, payload `{"project_id":"dz23-test","source":"codex-validation"}`.
Não foi criado pelo produto nem por esta auditoria: nenhuma referência a esse nome
existe no código. Não pode contaminar busca alguma, porque toda consulta do produto
nomeia a coleção como `dz23_{tenantId}_{module}` e o Qdrant só busca na coleção
nomeada.

**Deixada intacta de propósito**, conforme a instrução de não apagar por suspeita.
Sugestão, não ação: remover em janela de manutenção, com o comando abaixo, depois
de confirmar com quem rodou a validação.

    DELETE /collections/dz23_test_collection

## Ausência de cópia de segurança do Qdrant — decisão consciente

O backup diário cobre Postgres, não o Qdrant. Isso é aceitável **exatamente
porque** o Qdrant é derivado: o que tem fonte se reconstrói, o que não tem fonte
também não estaria protegido por um dump vetorial que ninguém validou restaurar.
A proteção real do conteúdo de conhecimento é o backup do Postgres, que já foi
provado restaurável (`pg_restore -l` lê 169 tabelas e 1196 objetos).
