# Contrato final de convergência — DZ23 principal

Data: 2026-08-27. Escopo: **exclusivamente** o projeto principal DZ23.
Não é DZ23 Barber. Não é DZ23 Beauty.

Vocabulário de estado: `PASS` · `FAIL` · `UNVERIFIED` · `EXTERNAL_PENDING` ·
`NOT_APPLICABLE_JUSTIFIED` · `READY`.

`UNVERIFIED` significa "não conferi". `EXTERNAL_PENDING` significa "conferi até
onde alcanço; o resto depende de credencial, aparelho ou terceiro que não tenho".
São coisas diferentes e este contrato não as mistura.

## A. Memória da Sofia

| Campo | Estado |
|---|---|
| `SOFIA_MEMORY_ROOT_CAUSE` | `PASS` — identificador de ponto em formato recusado pelo Qdrant |
| `SOFIA_MEMORY_DEFECT_PROVEN_LIVE` | `PASS` — IDs históricos reais devolvem HTTP 400 contra o Qdrant de produção |
| `SOFIA_MEMORY_FIX_IMPLEMENTED` | `PASS` — `identificadorParaQdrant()` (UUIDv5 determinístico) |
| `SOFIA_MEMORY_FIX_PROVEN_LIVE` | `PASS` — os mesmos IDs passam a HTTP 200; coleção de prova removida |
| `SOFIA_MEMORY_FIX_UNIT_TESTED` | `PASS` — 8 testes |
| `SOFIA_MEMORY_DELETE_SYMMETRY` | `PASS` — apagar usa a mesma conversão da gravação |
| `SOFIA_MEMORY_PAYLOAD_TRACEABILITY` | `PASS` — `documentKey` guarda a chave original |
| `SOFIA_MEMORY_EXISTING_POINTS_SAFE` | `PASS` — os 6 pontos vivos são UUID e atravessam a conversão intactos |
| `SOFIA_MEMORY_E2E_SEMANTIC` | `PASS` — 2026-08-27 contra Qdrant e OpenAI reais: indexar 3/3, buscar "quanto custa cortar o cabelo?" traz o documento certo no topo (0,606), o parcialmente relacionado em segundo (0,316) e o irrelevante por último (0,153) |
| `SOFIA_MEMORY_E2E_SEPARATION` | `0,453` entre o relevante e o irrelevante |
| `SOFIA_MEMORY_E2E_CLEANUP` | `PASS` — coleção de prova removida; nenhum resíduo deixado em produção |
| `SOFIA_MEMORY_HISTORICAL_LOSS` | **irrecuperável** — 416 de 426 indexações falharam entre 2026-07-09 e 2026-08-25 |
| `SOFIA_MEMORY_LOSS_RECONSTRUCTIBLE` | `NÃO` — o texto nunca foi persistido em Postgres |

## B. Compatibilidade vetorial

| Campo | Estado |
|---|---|
| `VECTOR_PROVIDER_IDENTITY` | `PASS` — `EmbeddingProviderIdentity` nos 3 provedores |
| `VECTOR_ORIGIN_STAMPED` | `PASS` — `embeddingProvider`, `embeddingModel`, `embeddingDimensions` no payload |
| `VECTOR_DIMENSION_UNIFORM` | `PASS` — todas as coleções de produto são 1536 |
| `VECTOR_DISTANCE_UNIFORM` | `PASS` — todas Cosine |
| `VECTOR_SILENT_MIXING_POSSIBLE` | `NÃO` — o Qdrant fixa a dimensão por coleção e recusa vetor de outro tamanho |
| `VECTOR_FAKE_PROVIDER_IN_PRODUCTION` | `NÃO` — a fábrica devolve `undefined` em produção sem provedor real |
| `VECTOR_INTERNAL_ROUTES_IN_PRODUCTION` | `NÃO` — desligadas por `NODE_ENV === 'production'`; conferido ao vivo (404 e 403) |

## C. Contaminação histórica do Qdrant

| Campo | Estado |
|---|---|
| `QDRANT_CONTAMINATION_INVESTIGATED` | `PASS` |
| `QDRANT_PRODUCT_CONTAMINATION_FOUND` | `NENHUMA` |
| `QDRANT_STRAY_COLLECTION` | `dz23_test_collection` — 1 ponto, dimensão 4, `source: codex-validation` |
| `QDRANT_STRAY_ORIGIN` | externa — nenhuma referência a esse nome no código do produto |
| `QDRANT_STRAY_CAN_CONTAMINATE` | `NÃO` — toda consulta nomeia `dz23_{tenantId}_{module}` |
| `QDRANT_STRAY_DELETED` | `NÃO` — deixada intacta conforme a instrução de não apagar por suspeita |
| `QDRANT_BACKUP_COVERAGE` | `NÃO COBRE` — aceitável: dado derivado; runbook em `MEMORY_REINDEX_RUNBOOK.md` |
| `POSTGRES_BACKUP_RESTORABLE` | `PASS` — `pg_restore -l` lê 169 tabelas e 1196 objetos |

## D. Desempenho

| Campo | Valor |
|---|---|
| `INITIAL_JS_BYTES_BROTLI` | **60 018** |
| `INITIAL_JS_BYTES_RAW` | 199 923 |
| `INITIAL_CSS_BYTES_BROTLI` | 8 214 |
| `HTML_TRANSFER_BROTLI` | 13 077 |
| `TOTAL_JS_CHUNKS` | 321 |
| `TOTAL_JS_BYTES_RAW` | 3 847 495 (carregamento tardio) |
| `LCP_DESKTOP_MEDIAN` | 431 ms (faixa boa) |
| `LCP_MOBILE_MEDIAN` | 1491 ms (faixa boa) |
| `CLS_DESKTOP` / `CLS_MOBILE` | 0,000 / 0,000 |
| `TBT_MOBILE_MEDIAN` | 281 ms — dispersão medida de 212% |
| `TBT_IS_CORE_WEB_VITAL` | `NÃO` — métrica de laboratório |
| `A27_LANDING_HYDRATION` | `EXTERNAL_PENDING_FIELD_VALIDATION` |
| `INP_FIELD_DATA` | `EXTERNAL_PENDING` — exige volume de visitante real |
| `CONSOLE_ERRORS` | `0` — portão permanente |
| `INTERNAL_ADDRESS_IN_BUNDLE` | `0` — portão permanente bloqueia `127.0.0.1` e `localhost` |

## E. SEO e indexação

| Campo | Estado |
|---|---|
| `SOFT_404_RESOLVED` | `PASS` |
| `SITEMAP_URLS` | 4 — `/`, `/termos`, `/privacidade`, `/excluir-conta` |
| `SITEMAP_URLS_ALL_200` | `PASS` — conferido como Googlebot |
| `TITLES_DISTINCT` | `PASS` |
| `CANONICAL_PER_PAGE` | `PASS` — cada página aponta para si |
| `TEXT_VOLUME_MIN` | 8 695 caracteres (home); máximo 16 946 |
| `REAL_404_RETURNS_404` | `PASS` — com `noindex, follow` e sem canonical |
| `UNKNOWN_URL_REDIRECTS_TO_HOME` | `NÃO` — 404 de verdade, como pedido |
| `APEX_REDIRECTS` | `PASS` — 308 |
| `APP_BLOCKED_TO_CRAWLER` | `PASS` |
| `SEARCH_CONSOLE_TECHNICAL` | `PASS` |
| `SEARCH_CONSOLE_RECRAWL` | `EXTERNAL_PENDING` — só o Google fecha |

## F. Analytics

| Campo | Estado |
|---|---|
| `POSTHOG_MODE` | servidor apenas — sem SDK de navegador, sem cookie, sem banner, sem mudança de CSP |
| `POSTHOG_MODULE_DEPLOYED` | `PASS` — presente no contêiner de produção |
| `POSTHOG_PROVIDER_ACTIVE` | `PASS` — log: `provider: posthog, configured: true` |
| `POSTHOG_KEY_AUTHENTIC` | `PASS` — prova diferencial: chave real 200, chave falsa 401 em `/decide/` |
| `POSTHOG_INGESTION_CONFIRMED` | `EXTERNAL_PENDING` — exige painel ou chave `phx_`; 200 no `/batch/` não prova nada |
| `ANALYTICS_BLOCKS_BOOT` | `NÃO` — ausência de configuração cai em `noop` |
| `EVENTS_SERVER_OBSERVABLE` | 8 |
| `EVENTS_CLIENT_REQUIRED` | 3 — declarados, nunca emitidos |
| `FALSE_EVENTS` | `0` |

## G. Segurança e isolamento

| Campo | Estado |
|---|---|
| `TENANT_ISOLATION` | `PASS` — 5 endpoints: 200 no próprio, 403 no alheio |
| `FORGED_JWT` | `PASS` — 401 |
| `PAYLOAD_ESCALATION` | `PASS` — 4/4 `VALIDATION_ERROR` |
| `HEADER_ESCALATION` | `PASS` — 4/4 403 |
| `TEST_ACCOUNT_ROLES_REVERTED` | `PASS` — 9 vínculos em `operator`, conferido em 2026-08-27 |
| `SECRETS_IN_REPO` | `0` |

## H. Infraestrutura ao vivo

| Campo | Valor |
|---|---|
| `SITE_HTTP` / `APP_HTTP` / `API_HEALTH` / `API_READY` | 200 / 200 / 200 / 200 |
| `MIGRATIONS_APPLIED` | 172 = 172 scripts (mais 111 de reversão) |
| `SCHEDULERS_ALIVE` | `PASS` — 2 locações, `fencing_token` 2403, atualizado há minutos |
| `CERT_MIN_DAYS` | 32 (`app.dz23.com.br`) |
| `WEBHOOK_FAILURES_7D` | 0 |

## I. Mobile

> **Fora da v1 (DEC-54, F0-B8).** Tabela abaixo é histórica; documento arquivado em
> `docs/arquivo/MOBILE_STATE.md`. As rotas `/api/mobile/auth/*` foram removidas.

Quatro estados separados (histórico).

| Campo | Estado |
|---|---|
| `MOBILE_CODE_STATE` | `PASS` — 40 testes, 7 arquivos |
| `MOBILE_SCREEN_TESTS` | `PASS` — 19 testes, 6 telas |
| `MOBILE_OTA_CONFIG_STATE` | `PASS` |
| `MOBILE_OTA_PUBLISHED` | `EXTERNAL_PENDING` |
| `MOBILE_BUILD_STATE` | `EXTERNAL_PENDING` — sem credencial EAS nesta sessão |
| `MOBILE_DEVICE_TEST_STATE` | `EXTERNAL_PENDING` |
| `MOBILE_STORE_STATE` | `EXTERNAL_PENDING` |

## J. Runbooks e estratégias entregues

| Campo | Estado |
|---|---|
| `MEMORY_REINDEX_RUNBOOK` | `READY` |
| `GOOGLE_OAUTH_SECRET_ROTATION_RUNBOOK` | `READY` — não executado: exige console do Google Cloud |
| `E2E_ADMIN_TEST_STRATEGY` | `READY` — sem criar conta, sem redefinir senha do proprietário |
| `GITHUB_APP_MIGRATION` | `READY` — PAT **não** revogado; sequência segura documentada |
| `GOOGLE_OAUTH_REGISTERED` | `PASS` — callback ao vivo 302 preservando `code` e `state` |

## J2. Publicação desta correção — 2026-08-27

| Campo | Estado |
|---|---|
| `BACKEND_LINT` | `PASS` |
| `BACKEND_TYPECHECK` | `PASS` |
| `BACKEND_TESTS` | `PASS` — 2592 passam, 8 pulados, **0 falhas**, saída 0 |
| `SECRET_SCAN` | `PASS` — nenhum segredo no diff nem nos arquivos novos |
| `COMMIT` | `f3d92183` |
| `PUSH` | `PASS` — `release/dz23-nichos-field-20260815` |
| `DEPLOY_API` | `PASS` — contêiner novo, arranque 2026-08-27T05:54:47Z |
| `DEPLOY_CODE_PRESENT` | `PASS` — `identificadorParaQdrant` presente no `.js` compilado dentro do contêiner |
| `HEALTH` / `READINESS` | 200 / 200 |
| `ERROS_DESDE_ARRANQUE` | `0` |
| `ANALYTICS_NO_CONTAINER_NOVO` | `PASS` — `provider: posthog, configured: true` |
| `PUBLIC_SURFACE_GATE` | `PASS` — portão de produção reexecutado após o deploy |
| `MEMORY_COUNTER_BASELINE` | 416 falhas / 10 gravadas — congelado no momento do deploy |
| `MEMORY_FIX_FIELD_CONFIRMATION` | `EXTERNAL_PENDING` — depende da primeira mensagem real; o critério é `memory_index_stored` crescer sem `AI_MEMORY_INDEX_FAILED` novo |

O critério de confirmação em campo é objetivo e não depende de interpretação:
qualquer indexação registrada depois de `2026-08-27 05:54:47` deve aparecer como
`memory_index_stored / success`. Se aparecer um `AI_MEMORY_INDEX_FAILED` novo, a
correção não cobriu o caso e o defeito continua aberto.

## K2. Por que o defeito sobreviveu meses com a suíte verde

Ao corrigir a conversão de identificador, dois testes antigos passaram a falhar:
`tests/qdrant-http-adapter.test.ts` afirmava, em `toMatchObject`, que o
identificador `doc-1` chega ao Qdrant **sem conversão** — exatamente a forma que
o Qdrant recusa com HTTP 400.

O teste não estava apenas incompleto. Ele **codificava o comportamento quebrado**
e o defendia: qualquer tentativa de corrigir a gravação faria a suíte ficar
vermelha, e a leitura natural seria "a correção quebrou o teste" em vez de "o
teste sempre esteve errado". Um teste assim é pior que teste nenhum, porque
converte a suíte verde em prova de que está tudo bem.

Foi possível notar porque a verificação foi feita **contra o Qdrant real**, não
contra o duplo de teste. O duplo aceitava qualquer identificador; o serviço de
verdade recusava. Esse é mais um caso da família de defeitos já nomeada nesta
missão: *toda vez que a verificação e a publicação rodam em ambientes diferentes,
a diferença é onde o defeito mora*.

Os dois testes foram reescritos para o contrato correto — identificador
convertido, chave original preservada em `documentKey`, e a remoção obrigada a
usar a mesma conversão da gravação, com o comentário explicando por que a
afirmação anterior era falsa.

| Campo | Estado |
|---|---|
| `LEGACY_TESTS_ENCODING_DEFECT_FOUND` | 2 — em `qdrant-http-adapter.test.ts` |
| `LEGACY_TESTS_REWRITTEN` | `PASS` |
| `DEFECT_DETECTED_BY` | verificação contra serviço real, não contra duplo de teste |

## K. Dívida conhecida, registrada e não escondida

| Item | Onde |
|---|---|
| 28 violações WCAG nas telas administrativas | `evidence/auditoria-admin.json` |
| Transbordo em 390 px em 3 telas administrativas | idem |
| 416 memórias de conversa perdidas em definitivo | `MEMORY_REINDEX_RUNBOOK.md` |
| `dz23_test_collection` residual | deixada intacta de propósito |
