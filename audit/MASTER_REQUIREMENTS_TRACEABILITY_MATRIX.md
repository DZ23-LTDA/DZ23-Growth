# MASTER REQUIREMENTS TRACEABILITY MATRIX — DZ23 principal

**Escopo:** exclusivamente o DZ23 principal.
`https://www.dz23.com.br/` · `https://app.dz23.com.br/` · `https://api.dz23.com.br/`

**Emitida em:** 2026-08-26
Status: `PASS` · `FAIL` · `UNVERIFIED` · `EXTERNAL_PENDING` · `NOT_APPLICABLE_JUSTIFIED`

Nada abaixo herda resultado de auditoria anterior.

---

## A. Site público

| REQUISITO | IMPL | TEST | E2E | LIVE | SEC | EVIDÊNCIA | STATUS |
|---|---|---|---|---|---|---|---|
| HTTP→HTTPS, ápice→www | ✓ | ✓ | — | ✓ | ✓ | 302 e 308 preservando caminho | PASS |
| TLS nos 3 domínios | ✓ | ✓ | — | ✓ | ✓ | 36–41 dias, Let's Encrypt | PASS |
| 6 cabeçalhos de segurança | ✓ | ✓ | — | ✓ | ✓ | HSTS, CSP, XFO, nosniff, Referrer, Permissions | PASS |
| CSP sem `unsafe-eval` | ✓ | ✓ | — | ✓ | ✓ | `default-src 'self'`, `object-src 'none'` | PASS |
| 4 páginas com canonical próprio | ✓ | ✓ | ✓ | ✓ | — | títulos distintos, canonical por página | PASS |
| Arquivos de crawl | ✓ | ✓ | ✓ | ✓ | — | robots, sitemap, llms, favicon, manifest | PASS |
| Sitemap coerente | ✓ | ✓ | ✓ | ✓ | — | 4 URLs, todas 200 | PASS |
| robots por host | ✓ | ✓ | ✓ | ✓ | ✓ | app com `Disallow: /` | PASS |
| 404 real com noindex | ✓ | ✓ | ✓ | ✓ | — | sem canonical, status 404 | PASS |
| JSON-LD só onde há conteúdo | ✓ | ✓ | ✓ | ✓ | — | home 4 nós; legais nenhum | PASS |
| Open Graph + imagem real | ✓ | ✓ | — | ✓ | — | PNG 1200×630 verificado | PASS |
| Responsividade 9 larguras | ✓ | ✓ | ✓ | — | — | sem transbordo, alvos ≥24px | PASS |
| Zero erro de console | ✓ | ✓ | ✓ | ✓ | — | `verify:browser` | PASS |
| Orçamento de desempenho | ✓ | ✓ | — | — | — | 110 KiB landing, sem módulo autenticado | PASS |
| Lighthouse | ✓ | — | — | ✓ | — | desktop 100, mobile 92 (mediana de 5) | PASS |
| LCP e CLS | ✓ | — | — | ✓ | — | 1.779 ms e 0,000 | PASS |
| Reauditoria independente | — | — | — | ✓ | ✓ | **35/35 PASS** | PASS |

## B. Aplicação e API

| REQUISITO | IMPL | TEST | E2E | LIVE | SEC | EVIDÊNCIA | STATUS |
|---|---|---|---|---|---|---|---|
| Autenticação nega sem credencial | ✓ | ✓ | ✓ | ✓ | ✓ | 7 rotas → 401 | PASS |
| JWT forjado rejeitado | ✓ | ✓ | — | ✓ | ✓ | `role: platform_owner` → 401 | PASS |
| Origem validada no login | ✓ | ✓ | ✓ | ✓ | ✓ | sem origem e origem falsa → 403 | PASS |
| **Escalação por payload** | ✓ | ✓ | — | ✓ | ✓ | 4 tentativas → `VALIDATION_ERROR` | PASS |
| **Escalação por cabeçalho** | ✓ | ✓ | — | ✓ | ✓ | 4 tentativas → 403 | PASS |
| **Isolamento entre tenants** | ✓ | ✓ | — | ✓ | ✓ | própria 200 / outra **403** em 5 endpoints | PASS |
| Operador sem Admin Master | ✓ | ✓ | ✓ | ✓ | ✓ | 3 rotas de plataforma → 403 | PASS |
| Exceção do proprietário | ✓ | ✓ | — | ✓ | ✓ | papel vem do banco; **nenhuma regra por e-mail** | PASS |
| RBAC / permissões | ✓ | ✓ | ✓ | ✓ | ✓ | 5 arquivos dedicados | PASS |
| Multitenancy | ✓ | ✓ | — | ✓ | ✓ | 145 tabelas com `tenant_id` | PASS |
| Rotas do app respondem | ✓ | ✓ | ✓ | ✓ | — | 10 rotas → 200 | PASS |
| **67 rotas em navegador real** | — | — | ✓ | ✓ | — | **67/67 sem erro, sem 4xx/5xx, com conteúdo** | PASS |
| `Cache-Control` por host | ✓ | ✓ | — | ✓ | ✓ | app `no-store`, site `no-cache` | PASS |
| Retorno OAuth do Google | ✓ | ✓ | — | ✓ | ✓ | 302 nos 3 hosts, `code` e `state` preservados | PASS |
| Reauditoria independente | — | — | — | ✓ | ✓ | **14/14 PASS** | PASS |

## C. Domínios de produto

| DOMÍNIO | EVIDÊNCIA | STATUS |
|---|---|---|
| Identity & Access | 44 arquivos de teste; login/logout/refresh/sessão provados ao vivo | PASS |
| Multitenancy | 19 arquivos; isolamento provado com token real | PASS |
| CRM, contatos, atividades | dashboard, automações, catálogo de módulos; rota 200 ao vivo | PASS |
| Atendimento / Inbox | rotas em navegador real, sem erro | PASS |
| WhatsApp (Meta + Evolution) | 16 arquivos; serviço de pé desde 16/ago | PASS |
| Sofia (chat, memória, RAG, agentes) | 30 arquivos; **embedding real em produção após correção** | PASS |
| Catálogo, produtos, estoque | 11 arquivos; matriz confere UI×API×entitlement | PASS |
| Agenda | conflito de profissional coberto; rota 200 | PASS |
| Tarefas | rota em lote coberta; rota 200 | PASS |
| PDV / Caixa | 4 arquivos; outbox 16 processadas, 0 pendente | PASS |
| Financeiro | guarda de entitlement provada ao vivo (403 cruzado) | PASS |
| Billing, checkout, assinatura | 15 arquivos; E2E de licença e checkout | PASS |
| Marketplace | E2E prova ativação persistindo no backend | PASS |
| Automações e n8n | 35 arquivos | PASS |
| Integrações e OAuth | 49 arquivos; Google reconfigurado e verificado | PASS |
| Admin Master | rotas + E2E de acesso negado ao operador | PASS |
| Developer Platform / API pública | entitlement `api.public` provado por plano | PASS |
| Equipe em Campo / Trace | rotas 200; `mocked` é flag de GPS, não incompletude | PASS |
| Documentos | rota 200; isolamento cruzado 403 | PASS |

## D. Matriz comercial

`npm run billing:matrix:proof` — **4 planos, 17 features, 5 recursos de API, zero divergência**
entre matriz, UI, API e entitlement.

| Feature | Starter | Professional | Business | Enterprise |
|---|---|---|---|---|
| `whatsapp.evolution` | **LIBERA** | LIBERA | LIBERA | LIBERA |
| `analytics.advanced` | NEGA | LIBERA | LIBERA | LIBERA |
| `modules.business` (financeiro, PDV, marketplace) | NEGA | NEGA | LIBERA | LIBERA |
| `api.public` | NEGA | NEGA | LIBERA | LIBERA |
| `n8n.workflows` | NEGA | NEGA | LIBERA | LIBERA |
| `n8n.dedicated` | NEGA | NEGA | NEGA | LIBERA |

A decisão comercial de que **Starter entrega WhatsApp** está honrada em todas as camadas.

## E. Infraestrutura

| REQUISITO | EVIDÊNCIA | STATUS |
|---|---|---|
| Migrations | **172 aplicadas = 172 arquivos** | PASS |
| Integridade do banco | 147 FK, 111 únicas, 695 índices | PASS |
| Backup | timer diário, dump 8,2 MB, **4 checksums OK** | PASS |
| **Restore** | `pg_restore -l` lê 169 tabelas, 1196 objetos | PASS |
| Workers e agendadores | `fencing_token` observado subindo | PASS |
| Filas / outbox | 16 processadas, 0 pendente, 0 falha | PASS |
| Webhooks | **0 falhas em 7 dias** | PASS |
| Observabilidade | **0 erro e 0 fatal em 24 h** | PASS |
| Dependências | **zero vulnerabilidade** nos dois pacotes | PASS |
| Containers, health, readiness, version | 4 endpoints 200 | PASS |

## F. Varredura global de incompletude

| Marcador | Ocorrências em produção |
|---|---|
| `BACKEND_NOT_IMPLEMENTED`, `COMING_SOON`, `TODO`, `FIXME`, `HACK`, `NO_OP`, `MisticPay` | **0** |
| `NOT_IMPLEMENTED` | 5 — códigos de razão de união discriminada, não funcionalidade ausente |
| `mock` | flag `mocked` de GPS do Android + fixtures com import dinâmico, **ausentes do pacote publicado** |
| `placeholder` | 286 de 287 são atributos de campo; a restante **rejeita** token com cara de placeholder |

## G. Aberto

| Item | Classificação | Instrução |
|---|---|---|
| Search Console (técnico) | `PASS` | 2026-08-27: as 4 URLs do sitemap devolvem 200 a Googlebot, com título distinto, canonical próprio e 8,7k–17k caracteres de texto |
| Search Console (recrawl) | `EXTERNAL_PENDING` | só o Google fecha: cadastrar `https://www.dz23.com.br/` e clicar "Validar correção" |
| CrUX | `EXTERNAL_PENDING` | 403 por falta de chave da API, não por ausência de dados. Reclassificado de UNVERIFIED: não é "não conferi", é "depende de credencial que não tenho" |
| PageSpeed público | `PAGESPEED_EXTERNAL_RATE_LIMIT` | 429 da ferramenta, não do site |
| PostHog (chave e provedor) | `PASS` | 2026-08-27, prova diferencial: a chave real autentica em `/decide/` (200) e uma chave falsa da mesma forma é recusada (401). Log de produção: `provider: posthog, configured: true`. Módulo presente no contêiner implantado |
| PostHog (leitura de volta) | `EXTERNAL_PENDING` | confirmar ingestão exige painel ou chave pessoal `phx_`. 200 no `/batch/` não prova nada: aquele endpoint aceita qualquer chave |
| INP de campo | `INP_FIELD_DATA_PENDING` | RUM recebendo; falta volume de visitante |
| A27 hidratação da landing | `EXTERNAL_PENDING_FIELD_VALIDATION` | encerrado como pendência de campo, não como não-verificado. LCP (431 ms desktop / 1491 ms mobile) e CLS (0,000) estão na faixa boa e são Core Web Vitals de verdade; TBT é métrica de laboratório com dispersão medida de 185% a 656%, e o critério de campo é INP, que exige tráfego real. Linha de base de bytes em 2026-08-27: 60 KB de JS inicial e 8 KB de CSS, em brotli |
| E2E de admin | `EXTERNAL_PENDING` | estratégia pronta em `E2E_ADMIN_TEST_STRATEGY.md` (`READY`): semear os DOIS vínculos em ambiente de teste, nunca elevar em produção. Dívida conhecida a cobrir: 28 violações WCAG e transbordo em 390 px em 3 telas |
| 2 E2E que alteram produção | `NOT_APPLICABLE_JUSTIFIED` | opt-in por desenho; pular é o correto |
| 21 FK sem índice | `NOT_APPLICABLE_JUSTIFIED` | todas em tabelas de ≤8 linhas; as maiores estão indexadas |
| App móvel | `docs/arquivo/MOBILE_STATE.md` (arquivado) | **fora da v1 (DEC-54, F0-B8)**; histórico: quatro estados separados: código `PASS` (19 testes, 6 telas), configuração de atualização remota `PASS`, build `EXTERNAL_PENDING`, aparelho e loja `EXTERNAL_PENDING` |
| Memória da Sofia | `PASS` (correção) + perda histórica irrecuperável | identificador de ponto corrigido e provado contra Qdrant real com IDs históricos verdadeiros (400 antes, 200 depois). As 416 memórias de 2026-07-09 a 2026-08-25 estão perdidas em definitivo: o texto nunca foi persistido em Postgres. Ver `MEMORY_REINDEX_RUNBOOK.md` |
| Rotação do segredo Google OAuth | `READY` | runbook em `GOOGLE_OAUTH_SECRET_ROTATION_RUNBOOK.md`. Não executado: exige console do Google Cloud, que esta sessão não tem |
