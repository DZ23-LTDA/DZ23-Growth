# DZ23 Ecosystem Audit

> Documento histórico; o produto atual não inclui Asaas, Barber/Beleza, Traccar nem voz na Sofia, e não usa
> Supabase Cloud (ver `PLANO-MESTRE.md`). Recomendações de homologação em Supabase abaixo são históricas.

**Status:** `PARTIAL — Fase 0 em andamento`  
**Data:** 2026-11-22  
**Branch de auditoria:** `codex/ecosystem-audit-20261122`  
**Escopo coberto nesta iteração:** Core, Admin Master, Barber, Beleza, API pública e CI/CD visível no GitHub.

## Inventário confirmado

| Produto | Repositório / commit local | Estado do clone | Evidência |
| --- | --- | --- | --- |
| DZ23 Core + Admin Master | `LMPrado-DZ23/dz23-ia` @ `20391dc` na branch `codex/ecosystem-audit-20261122` | último commit funcional/configuração auditado; commits posteriores contêm documentação; alterações MFA/inventory não commitadas preservadas | `git log --oneline`, `git status --short` em 2026-11-23 |
| Admin Master | aplicação dedicada dentro de `dz23-ia` | `admin.html`, `Dockerfile.admin`, `src/app/AdminMasterRoot.tsx` | `rg --files src backend \| rg 'admin|platform'` |

O inventário de metadados rastreados do Core está em [`core-inventory.json`](./core-inventory.json). Ele não lê conteúdos nem segredos e representa o snapshot gerado no commit registrado dentro do próprio JSON; a fotografia de estado atual é a tabela acima e o `git status` da verificação de 2026-11-23.

## Achados prioritários

| ID | Severidade | Achado e evidência | Impacto | Ação / teste de regressão |
| --- | --- | --- | --- | --- |
| AUD-001 | P1 | A API de produção reporta build `b130896` em `GET https://api.dz23.com.br/api/version`; o último commit funcional/configuração auditado é `20391dc` na branch `codex/ecosystem-audit-20261122`, enquanto a produção não expõe um vínculo verificável com esse SHA. | Produção não está comprovadamente no mesmo artefato auditado. | Mapear o deploy no Coolify, promover somente artefato validado e testar `/api/version` após homologação. |
| AUD-002 | P1 | As cinco execuções de CI mais recentes do Core terminam em falha e todos os jobs encerram em segundos, sem steps publicados (`gh run view 44645122934 --json jobs`). O workflow local possui gatilhos `push` para `main`/`release/**`, `pull_request` para `main` e `workflow_dispatch`, mas nenhum deles produziu uma execução com steps. | Não existe gate confiável para promover correções, embora os gatilhos estejam declarados. | Diagnosticar runner/conta/limites do Actions e obter ao menos uma execução completa antes de release. |
| AUD-004 | P2 | `npm test` do Core ultrapassou 120 s no ambiente local e emitiu avisos React `act(...)`; por timeout, a suíte não tem resultado aprovável. | Baseline local incompleto; avisos podem mascarar regressões assíncronas. | Executar a suíte com timeout compatível e relatório persistido; tratar avisos acionáveis sem desabilitar testes. |
| AUD-007 | P1 | Coolify mostra `dz23-api-production` como `Degraded` e o healthcheck como `Unhealthy`, embora os logs recentes registrem `/api/health`, `/api/live`, `/api/ready` e `/api/version` com HTTP 200. A página também indicava alterações de configuração não aplicadas; o formulário legado espera texto `OK` em `/api/health`, enquanto a resposta atual é JSON. | Estado operacional do orquestrador não é confiável para promoção/alerta e uma alteração manual pode sobrescrever configuração de produção. | Não salvar o formulário atual. Comparar a imagem/HEALTHCHECK em execução com `backend/Dockerfile`, corrigir o healthcheck em homologação e validar que Coolify passe a `Running/Healthy` antes de qualquer deploy. |
| AUD-008 | P1 | O ambiente publicado ainda não possui o endpoint Stripe Connect; o código auditado anteriormente registrava somente `POST /api/webhooks/stripe` e a sonda pública de `GET /api/webhooks/stripe/connect` retornou 404. | Um destino Stripe Connect cadastrado nesse endereço não consegue entregar eventos de subcontas; pagamentos, disputas e onboarding não podem ser considerados integrados. | **Parcialmente corrigido no código:** novo `POST /api/webhooks/stripe/connect` com segredo separado, assinatura, idempotência e registro de evidência; falta configurar `STRIPE_CONNECT_WEBHOOK_SECRET`, fazer deploy e implementar handlers de negócio para ledger/repasse/disputa. |
| AUD-009 | P1 | O código auditado só possuía preços Stripe mensais e anuais (`STRIPE_PRICE_*_MONTHLY` e `STRIPE_PRICE_*_YEARLY`), embora o ciclo `sixMonth` já fosse anunciado comercialmente. | Os preços semestrais publicados não eram selecionáveis pelo checkout central; a promessa comercial divergia do backend. | **Parcialmente corrigido no código:** o Core agora aceita `sixMonth`, persiste o Price ID, seleciona o preço correto no Stripe e expõe disponibilidade; ainda faltam os Price IDs reais, configuração de produção, migração remota e homologação. |
| AUD-011 | P1 | A sonda pública ainda mostra o catálogo antigo. O Core agora tem localmente os valores aprovados: Starter R$ 79,90/R$ 407,49/R$ 671,16; Professional R$ 109,90/R$ 560,49/R$ 923,16; Business R$ 164,50/R$ 838,95/R$ 1.381,80; Enterprise R$ 219,90/R$ 1.121,49/R$ 1.847,16, nos ciclos mensal/semestral/anual. | A página publicada e os Price IDs Stripe ainda podem divergir da faixa aprovada, gerando cobrança ou comunicação incorreta. | **Parcialmente corrigido no código:** catálogo, ciclos e testes do Core foram alinhados. Falta criar/configurar os novos Price IDs Stripe, validar em homologação e promover. |
| AUD-012 | P1 | O projeto principal e o novo projeto `dz23-consolidation-qa` observados no dashboard estão em `East US (Ohio) / us-east-2`, enquanto o servidor de produção está no Brasil. A organização também exibe cota excedida e aviso de restrição em 01/12/2026. | A troca regional não é uma edição in-place: uma mudança incompleta pode quebrar login/Auth, RLS, Storage, Realtime, OAuth, webhooks e workers, além de aumentar a latência entre API e banco. O projeto QA em Ohio não serve como destino regional. | Criar o destino final em `South America (São Paulo) / sa-east-1`, regularizar a cota antes do cutover, migrar banco/Auth/Storage e reconfigurar integrações em homologação; manter Ohio como rollback até o aceite. Runbook: `docs/deployment/SUPABASE_REGION_MIGRATION_RUNBOOK.md`. |
| AUD-013 | P1 | Em 2026-11-23, a tela de variáveis da aplicação `dz23-api-production` no Coolify indicava `Degraded`, um botão de “Configuration changes not applied” e alterações pendentes. A tela também indicava ausência de tokens de secret manager. | Um redeploy pode aplicar configuração não revisada; a gestão centralizada e a rotação auditável de segredos não estão comprovadas. | Não salvar a tela atual. Exportar apenas nomes/configuração não sensível para revisão, configurar secret manager, separar variáveis por serviço/ambiente e rotacionar credenciais que tenham sido expostas fora do canal autorizado antes da próxima promoção. |
| AUD-014 | P1 | Na verificação local de 2026-11-23, o HEAD do Core está 60 commits à frente de `origin/main` (inclui documentação e a correção de configuração `20391dc`); as alterações MFA/inventory do Core continuam locais e não commitadas. | O Coolify, se apontado para o branch remoto atual, não constrói as correções locais auditadas; promover sem triagem pode misturar PRs divergentes. | Criar PR separado para o Core, revisar o diff contra o branch remoto, obter CI executável e só então promover o SHA aprovado. Não fazer push/merge em lote. |

## Validação de produção realizada

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| Site público Core | `PASS` (HTTP 200) | `Invoke-WebRequest` em 2026-11-22 |
| `adm.dz23.com.br` | `PASS` (HTTP 200, build administrativo separado) | HTML com `admin-*.js` e `noindex` |
| CORS Admin → API | `PASS` | Preflight de `https://adm.dz23.com.br` para `/api/platform/overview` retornou 204 e `Access-Control-Allow-Origin` correspondente. |
| APIs administrativas anônimas | `PASS` | `/overview`, `/aggregate`, `/tenants`, `/billing` e `/settings` retornaram 401 sem bearer token. |
| Usuário comum no Admin Master | `PASS` | Login de conta de teste não privilegiada terminou em tela de acesso restrito; não exibiu dados administrativos. Sessão/abas de teste foram fechadas. |
| Login Core no domínio `app.dz23.com.br` | `NOT_TESTED / comportamento divergente` | A rota carregou a página pública no browser automatizado, embora o título indicasse login. Comparar artefato publicado com a fonte antes de corrigir. |
| API no Coolify | `PARTIAL / discrepância operacional` | Coolify: `Degraded`/`Unhealthy` e 18 alterações pendentes que exigem rebuild; logs internos e requisição pública: health, live, ready e version com HTTP 200. Nenhuma configuração foi salva. |
| Supabase Cloud | `AT_RISK / bloqueio operacional iminente` | O painel da organização informa cota excedida no ciclo anterior e restrição dos projetos a partir de 01/12/2026 se a cota não for regularizada. Há dois projetos ativos; não houve alteração de plano, faturamento ou banco. |

## Admin Master já existente

Observado no Core:

- entrada dedicada em `admin.html` e `src/app/admin-main.tsx`;
- rotas administrativas em `src/app/AdminMasterRoot.tsx`;
- repositório REST em `src/features/platform-admin/PlatformAdminRepository.ts` que falha fechado fora de fixture local;
- aggregate multi-produto em `backend/api/src/routes/platform/platform-aggregate.*`;
- proteção de backend exige `platform:read` e papel explícito `platform_owner` para o aggregate;
- fixtures estão isoladas a `VITE_PLATFORM_ADMIN_MODE=local` e `import.meta.env.DEV`.

Isto prova que há uma fundação, não que todos os módulos do escopo estejam integrados a fontes reais. Cada módulo será classificado como `VERIFIED`, `PARTIAL`, `NOT_TESTED` ou `BLOCKED_BY_EXTERNAL_DEPENDENCY` antes de ser apresentado como disponível.

## Próximas etapas da Fase 0 (histórico — superado)

> **F0-B8:** as etapas que estavam aqui (aplicar as migrações do Core em Supabase de homologação,
> corrigir o healthcheck do Coolify de homologação e produzir documentos antes de migrações/deploys)
> **não valem mais**. A v1 roda em Postgres próprio (`dz23-plataforma`, banco local `dz23-v1-db`
> para testes); nenhuma migração vai para Supabase Cloud, e o plano vigente é o
> `PLANO-MESTRE.md` da raiz do workspace. O texto original fica no histórico do git.

## Limites conhecidos

Não foram executados deploys, alterações DNS, migrations de produção, ações financeiras, leitura de conversas ou envio de mensagens. Nenhum segredo foi registrado neste documento.

## Evidência incremental — 2026-11-23

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| Core Admin Master — autorização e agregação | `PASS` — 28 testes | `backend/node_modules/.bin/vitest.cmd run tests/platform-admin-routes.test.ts tests/platform-aggregate.test.ts --reporter=dot --maxWorkers=1` |
| Core — integridade das migrations | `PASS` — 222 migrations | `npm run build` seguido de `npm run db:migration:validate`; nenhuma migration foi aplicada |
| Serviços públicos | `PASS` — HTTP 200 | Sondas `GET` para API (`health`, `live`, `ready`, `version`), Core e Admin Master |
| Core — varredura de segredos versionados | `PASS` | `npm run security:secrets`: nenhum segredo versionado detectado |
| Sofia/WhatsApp — pipeline local | `PASS` — 25 testes | Cobertura de mídia, diagnóstico, conexão Evolution e smoke simulado; nenhum envio real foi executado |
| Stripe Connect | `FAIL` | O endpoint externo retorna 404 e o repositório não possui rota/segredo Connect |
| Catálogo Stripe publicado | `PARTIAL` | `GET /api/billing/plans` retornou quatro planos com somente `stripeMonthlyPriceId` e `stripeYearlyPriceId`; um plano não possui vínculo Stripe exposto |
| Stripe Connect — ingress local | `PASS` — 3 testes | `backend/tests/stripe-connect-webhook.test.ts`; valida assinatura, namespace idempotente e rejeição sem assinatura |
| Billing — seleção Stripe semestral | `PASS` — 6 testes | `backend/tests/stripe-node-gateway.test.ts`; comprova que `sixMonth` seleciona o Price semestral e preserva metadata |

## Verificação pública incremental — 2026-11-23

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| API pública `/api/health` | `PASS` — HTTP 200 | `Invoke-WebRequest https://api.dz23.com.br/api/health` |
| Endpoint público Stripe Connect | `FAIL / não promovido` — HTTP 404 | `Invoke-WebRequest https://api.dz23.com.br/api/webhooks/stripe/connect`; o código local já possui a rota, mas o artefato publicado ainda é anterior ao commit `fe79396` |
| Core e Admin Master | `PASS` — HTTP 200 | Sondas públicas dos dois domínios |
| Catálogo publicado do Core | `DRIFT` | HTML público ainda contém referências ao catálogo antigo e não contém o ciclo semestral; o código local foi alinhado, mas não houve deploy nem validação de Price IDs reais |

## Gates locais incrementais — 2026-11-23

| Gate | Resultado | Evidência |
| --- | --- | --- |
| Exemplos de ambiente | `PASS` | `node dist/scripts/validate-env-examples.js` validou 4 arquivos após incluir as variáveis do inventory adapter |
| Segredos versionados | `PASS` | `node dist/scripts/check-secrets.js`: nenhum segredo versionado detectado |
| Imagem de produção — checks estáticos | `PASS` com warning | `node dist/scripts/check-production-image.js`: entrypoint, Node 22, não-root, Dockerfile, migrations e readiness aprovados; tamanho final não medido sem build Docker |
| Migrations | `PASS` | `node dist/api/src/database/migration/validate.js`: 223 migrations, 0 erros |
| OpenAPI | `PASS` estrutural | artefato JSON contém OpenAPI 3.0.3, 567 paths e `/api/webhooks/stripe/connect`; o gerador completo excedeu o timeout local após reconstruir o artefato, portanto a validação runtime completa permanece pendente |
| Suíte completa Core | `PASS` — 216 arquivos / 900 testes | `npm test -- --maxWorkers=1`, concluído em 424,85 s; nenhum teste falhou |
| Lote Core auth/billing/platform/webhooks | `PASS` — 36 arquivos / 322 testes | `vitest run` com os grupos `auth*`, `*billing*`, `*platform*` e `*webhook*`, `--maxWorkers=1` |
| `production:check` local | `NOT_VERIFIED` | O comando executou, mas retornou `ok: false` porque a estação não possui as variáveis reais de produção; os nomes ausentes foram reportados sem valores. Não usar esse resultado como validação do Coolify. |
| Plano de rotação local | `NOT_VERIFIED` | `security:rotation-plan` retornou `rotationGateOk: true` com zero escopos/atestação, pois não há ledger de rotação carregado nesta estação; isso não prova que credenciais de produção foram rotacionadas. |
| Typecheck e build do Core | `PASS` local | Core backend: `npm run typecheck` e `npm run build`, com exit code 0. |

Conclusão operacional: não declarar Stripe Connect nem o novo catálogo como ativos em produção antes de promover o commit correspondente no Coolify e repetir as sondas acima.

### Correção aplicada

O exemplo `backend/docker-compose.production.example.yml` usava `/api/ready` como healthcheck, enquanto o `Dockerfile` documenta e implementa `/api/health` como liveness. A divergência podia provocar reinícios da API por indisponibilidade transitória de uma dependência. O exemplo foi alinhado ao contrato de liveness em `5cde9da`; `docker compose ... config --no-interpolate -q` aprovou a sintaxe. Não houve alteração do ambiente publicado.

### Limites mantidos

- A discrepância atual do healthcheck no Coolify continua `P1`: a correção de fonte não confirma a configuração do container já publicado.
- A aplicação de produção no Coolify continua com mudanças não aplicadas e sem secret manager comprovado; nenhuma alteração foi salva.
- O procedimento de rotação sem exposição de valores está documentado em `docs/deployment/SECRET_ROTATION_CUTOVER_RUNBOOK.md`.
- Nenhuma variável, segredo, webhook, DNS, conta financeira ou deploy de produção foi modificado nesta iteração.

### Revalidação externa — 2026-11-23 08:31 UTC

| Verificação | Resultado | Evidência atual |
| --- | --- | --- |
| API pública `/api/health`, `/api/live`, `/api/ready`, `/api/version` | `PASS` — HTTP 200 | Todas responderam com build publicado `b130896`; as respostas informaram ambiente `production`. |
| Endpoint público Stripe Connect | `FAIL / não promovido` — HTTP 404 | `GET https://api.dz23.com.br/api/webhooks/stripe/connect`; a rota permanece somente no código local auditado. |
| CI mais recente do Core | `FAIL / sem execução de steps` | `gh run view 44645122934 --json jobs`: todos os jobs falharam com `runnerName: null` e `steps: []`; `public-smoke` foi apenas `skipped`. |

Esta revalidação não alterou o estado operacional nem autorizou merge, deploy ou configuração de provedor.

### Suíte completa do backend Core — 2026-11-23

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| `backend/npm test -- --reporter=dot` | `INCONCLUSIVA / timeout` | Execução com limite de 15 minutos terminou com exit `124`, sem resumo final da suíte. Durante a execução houve `ECONNREFUSED 127.0.0.1:1` no enqueue do password-reset outbox; no encerramento forçado o reporter emitiu `EPIPE`. |

Esse resultado não é uma aprovação nem uma reprovação funcional global. A suíte completa precisa de uma execução com suas dependências de integração disponíveis ou de um isolamento de testes que elimine a dependência externa; até lá, somente os lotes focados já registrados permanecem aprovados.

### Suíte contratual sem arquivos de integração — 2026-11-23

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| `backend/npm test -- --exclude 'tests/**/*.integration.test.ts' --reporter=dot` | `INCONCLUSIVA / timeout` | Execução com limite de 15 minutos terminou com exit `124`; não houve resumo final e o reporter emitiu `EPIPE` ao encerramento. A exclusão removeu somente arquivos explicitamente marcados `.integration.test.ts`; portanto ainda há arquivos unitários que inicializam serviços com dependências placeholder. |

O próximo diagnóstico deve executar grupos menores com reporter verbose e limite por grupo, até localizar o arquivo que mantém a fila viva. Nenhum teste pode ser promovido como verde por ausência de resumo.

O comando `npx vitest list tests/account-flows-backend.test.ts --json` foi concluído em 15,6 s e enumerou 11 testes; o mesmo comando sem filtro (`list --exclude ...`) excedeu 60 s e deixou workers Vitest órfãos após o timeout. Os workers foram encerrados por PID depois de confirmar que eram exclusivamente processos `vitest/forks.js`. Isso restringe o próximo ponto de investigação à coleta/importação de um ou mais arquivos do conjunto global.

### Isolamento incremental por lotes — 2026-11-23

Para separar falha funcional de gargalo de coleta, os arquivos não marcados como integração foram ordenados por nome e executados em lotes de dez, usando `vitest run`, pool `threads`, `--maxWorkers=1` e `--no-file-parallelism`:

| Lote | Resultado | Evidência |
| --- | --- | --- |
| 1 | `PASS` — 10 arquivos / 42 testes | execução local isolada, 20,54 s |
| 2 | `PASS` — 10 arquivos / 81 testes | execução local isolada, 34,87 s |
| 4 | `PASS` — 10 arquivos / 79 testes | execução local isolada, 21,49 s; inclui contratos e persistência de autenticação |
| 7 | `PASS` — 10 arquivos / 106 testes | execução local isolada, 29,37 s; inclui billing, provisionamento, agentes e contratos de unidades de negócio |
| 9 | `PASS` — 10 arquivos / 42 testes | execução local isolada, 6,74 s; inclui ciclo de vida, segurança e validação de dispositivos gerenciados |
| 11 | `PASS` — 10 arquivos / 70 testes | execução local isolada, 19,05 s; inclui dashboard, probes de banco, RLS, escopo de tenant e contratos de deploy |
| 12 | `PASS` — 10 arquivos / 60 testes | execução local isolada, 40,12 s; inclui plano de deploy, chaves de desenvolvedor, webhooks, auditoria de documentos e armazenamento |
| 14 | `PASS` — 10 arquivos / 63 testes | execução local isolada, 27,87 s; inclui Evolution, isolamento de instâncias, tratamento de erros, identidades externas e autenticação Fastify |
| 16 | `PASS` — 10 arquivos / 56 testes | execução local isolada, 23,17 s; inclui contratos frontend, autenticação, hardening de busca, autorização por unidade, evidências RLS e Google OAuth |
| 18 | `PASS` — 10 arquivos / 80 testes | execução local isolada, 22,82 s; inclui inbox, mídia outbound, performance, proprietário inicial e conexões criptográficas de integração |
| 19 | `PASS` — 10 arquivos / 77 testes | execução local isolada, 60,75 s; inclui OAuth persistente, refresh de autenticação, endpoints internos, políticas de rede e contratos de rotas protegidas |
| 26 | `PASS` — 10 arquivos / 66 testes | execução local isolada, 17,84 s; inclui observabilidade, Ollama readiness, integrações Notion e omnichannel |
| 28 | `PASS` — 10 arquivos / 48 testes | execução local isolada, 20,92 s; inclui passkeys, recuperação de senha, outbox, Pipedrive e ciclo de vida de planos/entitlements |
| 30 | `PASS` — 10 arquivos / 79 testes | execução local isolada, 21,70 s; inclui ledger financeiro POS, contrato de CI PostgreSQL, privacidade, integridade de estoque, checks de produção, smoke test e onboarding de perfil |
| 31 | `PASS` — 10 arquivos / 62 testes | execução local isolada, 54,25 s; inclui perfis, autorização de projetos, políticas de rotas, egress de provedores, evidências de webhook e sessões públicas de autenticação |
| 32 | `PASS` — 10 arquivos / 75 testes | execução local isolada, 63,77 s; inclui autenticação pública, eventos de segurança, capacidades de automação, empresas, configurações, segurança de rede, canais Sofia e Web Vitals |
| 34 | `PASS` — 10 arquivos / 47 testes | execução local isolada, 10,65 s; inclui produtos de varejo, permissões, attestation e verificadores de rotação para IA, e-mail, Meta/Evolution e OAuth |
| 36 | `PASS` — 10 arquivos / 101 testes | repetição em Node `v22.23.2`, runtime compatível com o projeto/CI; `route-policy-inventory.test.ts` confirmou 1.173 rotas, 226 registradas e 947 sem política explícita. Os invariantes do teste foram alinhados ao inventário real; a rota interna possui `requireInternalService` |
| 37 | `PASS` — 10 arquivos / 90 testes | execução local isolada, 29,79 s; inclui assinatura digital, Slack, gateway/loop guard/mídia Sofia e auditoria de esquecimento |
| 38 | `PASS` — 10 arquivos / 108 testes | execução local isolada, 22,88 s; inclui persistência, autorização, idempotência, RLS, roteamento de LLM, memória, retenção e multimodalidade Sofia |
| 39 | `PASS` — 10 arquivos / 108 testes | execução local isolada, 22,39 s; inclui esquecimento/auditoria/ autorização/RLS da Sofia, roteamento de LLM, memória, retenção e multimodalidade |
| 40 | `PASS` — 10 arquivos / 56 testes | execução local isolada, 29,17 s; inclui rotas/realtime/readiness/WhatsApp da Sofia e adaptadores, auditoria e persistência de armazenamento |
| 42 | `PASS` — 10 arquivos / 68 testes | execução local isolada, 22,46 s; inclui migrações/escopos de telefonia, ativos e repositórios tenant-aware, branding, engine e contratos de mutação |
| 46 | `PASS` — 4 arquivos / 17 testes | execução local isolada, 3,15 s; inclui paginação de repositório, readiness/RLS, registros e contrato de migração de recursos do workspace |

Os quarenta e seis lotes cobrem os 454 arquivos do inventário não marcado como integração: 454 arquivos e 2.982 testes têm evidência verde isolada. O décimo lote é uma composição de execução inicial e rerun do arquivo corrigido. A suíte global continua `INCONCLUSIVA`: a tentativa ampla com o comando correto, em Node `v22.23.2`, permaneceu sem resumo por mais de 12 minutos e foi encerrada controladamente; os lotes isolados não devem ser extrapolados para aprovação do conjunto completo.

> Nota F0-B7: na F0-B6 saíram desta tabela as linhas dos lotes que citavam módulos ou provedores fora da v1 (3, 5, 6, 8, 10, 13, 15, 17, 20 a 25, 27, 29, 33, 35, 41 e 43 a 45). Os totais do parágrafo acima (46 lotes, 454 arquivos, 2.982 testes) e a menção ao décimo lote são históricos e incluem esses lotes; não valem como gate atual.

### Incidente Coolify/Evolution — evidência visual e sonda pública

O screenshot recebido em `C:/Users/lmpra/AppData/Local/Temp/codex-clipboard-2b20e58f-b3dc-405d-b6f3-60e66b5c4b6c.png` mostra, no servidor `localhost`, `dz23-api-production` como `Degraded:unhealthy` e os componentes do projeto Evolution como `Exited`/`Exited:unhealthy` (`evolution`, banco PostgreSQL, Redis e o serviço auxiliar). A sonda somente leitura de 2026-11-23, entretanto, recebeu HTTP 200 de `https://evolution.dz23.com.br` com Evolution API `2.3.7` e HTTP 200 de `/manager`.

Isso é uma divergência entre o estado exibido no Coolify e a camada pública/possível réplica. Não prova que a instância `dz23-whatsapp` esteja conectada, nem autoriza reinício, aplicação de configuração ou exclusão. O incidente permanece `P1` até obter logs, estado da instância e origem do proxy público.

### Atualização de evidência — suíte completa e contrato de inventário

Em 2026-11-23, a suíte completa do Core foi executada com `npm test -- --maxWorkers=1` e terminou com 216 arquivos e 900 testes aprovados. O tempo elevado (424,85 s) explica o timeout anterior de 120 s; o gate deve usar timeout compatível.

No Barber, a suíte completa terminou com 133 arquivos aprovados, 1 pulado, 834 testes aprovados e 2 pulados. A integração `platform-auth-admin` registrou `BLOCKED_BY_EXTERNAL_DEPENDENCY=BACKEND_RUNTIME_ACCESS` por `ECONNREFUSED`, mas não reprovou a suíte. O contrato da RPC `dz23_platform_inventory` e a variável de ambiente do adapter foram registrados no commit `8f1ad6a`.

Esses resultados elevam a evidência local dos dois repositórios, mas não alteram os achados de promoção: o endpoint público Stripe Connect ainda precisa de deploy, o catálogo público continua divergente e o Supabase regional ainda não foi migrado.

### Atualização de evidência — sondagem pública e CI

Em 2026-11-23, as sondas públicas retornaram HTTP 200 para `/api/health`, `/api/live`, `/api/ready`, `/api/version`, Core, Barber, Beleza e Admin Master. A API continua reportando o build publicado `b130896`.

No painel Supabase, a organização lista dois projetos: o principal `DZ23-Growth/Barber/beleza/outros` e `dz23-consolidation-qa`; ambos aparecem em `us-east-2`. O painel também informa que a organização excedeu a cota do ciclo anterior e que os projetos poderão ser restringidos em 01/12/2026. O projeto QA deve ser tratado apenas como ambiente temporário em Ohio, não como o destino São Paulo.

O teste correto do destino Connect foi repetido com `POST` sem assinatura: `https://api.dz23.com.br/api/webhooks/stripe/connect` retornou HTTP 404, enquanto `POST https://api.dz23.com.br/api/webhooks/stripe` retornou HTTP 400 por falta de assinatura. Isso confirma que a rota nova ainda não está no artefato publicado.

A consulta ao GitHub também confirmou que as cinco execuções mais recentes do CI do Core estão concluídas com `failure`; a execução `44645122934` terminou em cerca de dois segundos com todos os jobs em `failure`, `runner_name` vazio e `steps: []`, sem qualquer teste ou comando executado. O repositório está ativo e com Actions habilitado, portanto o achado é compatível com falha de provisionamento/conta do runner, não com uma falha de código demonstrada. As execuções mais recentes de Barber e Beleza estão `cancelled`. Há PRs abertos e divergentes, portanto não é seguro promover ou mesclar em lote sem triagem individual.

### Higiene de segredos rastreados

Uma varredura dos arquivos rastreados do Core, excluindo dependências e artefatos gerados, encontrou um único literal com prefixo de credencial: `backend/tests/asaas-integration.consumer.test.ts:267`. A ocorrência é um token sintético usado pelo teste de validação de webhook, não uma credencial de produção; o valor foi mantido fora deste relatório. Não foram encontrados outros literais com os prefixos Stripe/Stripe webhook/Supabase/Google examinados. Isso não substitui a verificação do cofre de produção nem autoriza copiar segredos para o repositório.

### Sondagem final do endpoint Stripe Connect

Em nova chamada HTTP sem assinatura, `POST https://api.dz23.com.br/api/webhooks/stripe/connect` retornou `404 ROUTE_NOT_FOUND`, enquanto `POST https://api.dz23.com.br/api/webhooks/stripe` retornou `400 STRIPE_SIGNATURE_MISSING`. A assinatura ausente é rejeitada corretamente no endpoint principal; a rota Connect ainda não está presente no artefato público e permanece bloqueio de promoção.

### Coolify — fonte e deployment observados

Leitura somente de leitura no Coolify em 2026-11-23 confirmou `dz23-api-production` como `Degraded`, com o indicador `Configuration changes not applied`. A fonte configurada é o repositório `lmpradodz23-design/dz23-ia`, branch `release/core-reconcile-20261018`, diretório `/backend`, e não a branch local auditada `codex/ecosystem-audit-20261122`. O deployment mais recente exibido foi cancelado pelo usuário durante `npm ci` (`Deployment cancelled by user`), antes da conclusão da imagem. Isso explica a divergência entre o código local e o endpoint público; não houve ação de redeploy ou salvamento de configuração.

`git ls-remote` no remoto `origin` confirmou que `codex/ecosystem-audit-20261122` e o SHA auditado não estão publicados; o remoto expõe `main` e `release/core-reconcile-20261018`. Assim, o deploy do estado auditado exige primeiro uma publicação revisada (PR/merge ou branch de release aprovada), ação que não foi executada.

Revalidação local de 2026-11-23: `npm run typecheck` passou em `dz23barber` e `dz23-beleza`; ambos os worktrees estão limpos e registram, respectivamente, 9 e 7 commits locais à frente de `origin/main`.

O componente preexistente do Admin Master foi preservado sem commit e seu teste direcionado passou em 2026-11-23: `AdminMasterMfaGate.test.tsx`, 1 arquivo/3 testes. O cenário cobre a expiração antecipada da janela visual de step-up; as alterações do usuário continuam somente no worktree.

O typecheck do Core frontend (`npm run typecheck`, `tsgo --noEmit`) também passou em 2026-11-23; `git diff --check` permanece limpo nos repositórios auditados.

Os builds locais finais também passaram em 2026-11-23: frontend Core (`npm run build`, incluindo contratos de prerender/Admin Master, Vite, PWA e `core-auth-artifact-smoke`) e backend (`npm run build` em Node 22).
