# Progress

> Documento histórico; o produto atual não inclui Woovi/OpenPix nem n8n (ver `PLANO-MESTRE.md`).

## 2026-09-06 — public browser / billing contract review

- Public smoke rerun outside the sandbox verified the live public surface:
  - `smoke:public:safe` 8/8
  - `smoke:public` 25/25
  - `smoke:tls` 3/3
  - `smoke:version` confirmed build `ca514b5bf73c`
- Browser-side validators passed:
  - `verify:browser`: four public pages hydrated, zero console errors, no
    capture-origin residue, valid structured data, and a real 404 page
  - `verify:responsivo`: nine widths × four pages, no horizontal overflow and
    no touch target below 24px
  - `pwa:readiness`: 8/8
- Lightweight live timings were stable at roughly 0.08s for the main public
  pages probed in this pass.
- Live `/api/billing/plans` shows Enterprise present in the catalog but fail-
  closed for checkout (`monthly=false`, `yearly=false`) until approved pricing
  exists. That matches the current code, UI, API and production-check contract.
- No code change was needed for this slice; the evidence and documentation now
  reflect the current fail-closed state.

## 2026-09-06 — policyless-table adversarial review pass

- Reviewed the policyless-table inventory against live repository contracts,
  migrations, triggers, repository access paths, and focused runtime tests.
- Focused runtime proof passed: `8 files`, `69 tests`, all green, covering
  integration connections, public webhooks, company settings, membership, and
  billing boundaries.
- Disposition:
  - `plans` and `plan_features` are intentionally global catalog tables.
  - `companies`, `tenant_memberships`, `company_memberships`,
    `company_settings`, billing ledgers, external-identity ledgers, and
    integration ledgers are service-owned or trigger-coupled and did not yield
    a proven tenant-escape defect in the reviewed service paths.
- No production change was required for this slice; the audit trail now
  records the classification rather than treating every policyless table as an
  active defect.

## 2026-09-06 — surface reconnaissance: management route and managed workloads

- `https://painel-coolify.exemplo.invalid/login` responds HTTP 200, so the alternate
  authorized Coolify management route exists before any port-hardening work.
- Local exposure snapshot shows `coolify` bound on host port `8000` and
  `coolify-proxy` bound on host ports `80/443/8080`; `127.0.0.1:8080` was
  reset by the proxy on raw curl, so any restriction work must preserve the
  validated `painel-coolify.exemplo.invalid` login route.
- Suspected orphan inspection:
  - `z10puo8jyg1jr5vz07zn687d` is a managed Coolify standalone PostgreSQL
    database for the `evolution-api-project`, with a named persisted volume
    and no public port binding.
  - `drupal-r47eo7772oy651275wl6woot` is a managed Coolify/Traefik Drupal app
    with named volumes for sites/themes/modules/profiles and explicit ingress
    labels.
  - `esphome-hjufcxglmppexzpwast988fp` is a managed Coolify/Traefik ESPHome
    app with a persisted `/config` volume and explicit ingress labels.
- None of the inspected workloads were removed.

## 2026-09-06 — backup capability reconnaissance

- Local backup-capable infrastructure is present: the host runs the MinIO
  object store container `minio-dz23`, and the codebase includes the Coolify
  n8n backup/restore control plane with S3-verification logic.
- The evidence gathered so far is still local-capability evidence only; an
  externally proven off-site backup target is not yet established in this
  turn.

## 2026-09-06 — POS/fiscal RLS integration proof on disposable PostgreSQL

- Disposable isolated PostgreSQL runtime provisioned locally with unique
  container, network and volume names; no production target was reused.
- Supported migration path replayed successfully on the disposable DB, ending
  at `184/184` migrations with zero pending migrations after the additive
  `pos_fiscal_app_role_grants` and `business_units_company_select_grant`
  migrations.
- Targeted integration test `tests/database-rls-pos-fiscal.integration.test.ts`
  passed `2/2` after fixing the real root causes:
  - app-role write grants for POS/fiscal tables were missing;
  - the business-unit trigger path required a company SELECT grant;
  - the test fixture needed UUID company IDs, migration-role seeding for
    companies, idempotent cleanup across retries, and valid date arguments in
    the negative cases.
- Repo gates green for this increment: `db:migration:validate`, typecheck,
  lint, build, OpenAPI validate and secrets scan.
- Remaining broader post-audit work is now independent of the POS/fiscal RLS
  integration blocker; the disposable runtime can be cleaned after evidence is
  captured.

## Próxima ação válida

Continue the independent post-audit hardening loop: table-by-table
tenant/RLS/grant ownership classification, isolated restore drill, off-site
backup capability check, Coolify/Traefik exposure audit, orphan classification,
safe QA/integration evidence, and consolidated final reviews.

## 2026-09-06 — hardening pós-auditoria: POS/fiscal RLS de unidade

- Baseline de auditoria confirmou o gap real: tabelas de POS e importação fiscal
  com escopo de unidade ainda confiavam quase integralmente na camada de
  aplicação.
- `DatabaseService.withTenantScope()` passou a carregar `dz23.business_unit_ids`
  quando a scope o fornece, permitindo enforcement de unidade também no banco.
- Migration aditiva `20260906060000_pos_fiscal_rls.sql` habilita RLS/force RLS
  em `pos_cash_registers`, `pos_sales`, `pos_sale_items`, `pos_sale_payments`,
  `pos_cash_movements`, `pos_finalize_idempotency`,
  `pos_sale_integration_outbox` e `fiscal_received_product_imports`.
- Teste novo comprova três regras: rows legacy sem unidade continuam
  acessíveis, rows da própria unidade permanecem visíveis e reads/writes de
  outra unidade falham fechado.
- Gates locais até aqui: teste focado POS/fiscal RLS, typecheck, lint, build,
  OpenAPI validate, secrets scan e `db:migration:validate` verdes. A prova
  runtime desse teste agora está disponível no DB disposable isolado usado
  nesta rodada.

## Próxima ação válida

Fazer a revisão adversarial do diff, consolidar a documentação/evidência,
limpar o runtime descartável usado para a prova e seguir a auditoria de
superfície/restore/Coolify.

## 2026-09-06 — POS/fiscal RLS hardening publicado e production-proven

- Commit funcional publicado: `f6c81ac08046810ef8e3b61cc0e64a0cf8db0d69`.
- Coolify queued and finished: API `ot5vhwt5rfsn7hkqw73dj9cf`, frontend
  `k1hsdjl6dwagei0fbhumgcgj`.
- New runtime containers healthy on the pushed SHA:
  - API `ilpq1qfz496ec30yng1eg14g-185523355716`
  - frontend `lplf1bpjzgj7rb5ksyp6c1p3-184903779132`
- Public smoke via local reverse proxy: `/api/version`, `/api/health`,
  `/api/live`, `/api/ready`, `dz23.com.br`, `www.dz23.com.br` and
  `app.dz23.com.br` all responded as expected.
- In-container `production:check` on the new API image passed with only the
  expected `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` warning.
- The next safe checkpoint is the broader post-audit hardening loop
  (restore drill, off-site backup evidence, Coolify/Traefik exposure audit,
  safe QA/integration validation and orphan classification).

## 2026-09-05 — baseline iniciado

- Norte persistido e vinculado à decisão do proprietário.
- Git e memória de missão anterior conferidos.
- Stack, domínios, migrations, módulo state, onboarding, packs e superfícies de
  Sofia/Marketplace inventariados inicialmente.
- Capability map, gap analysis, domain map, arquitetura alvo e backlog inicial
  criados.
- Primeiro passo de convergência implementado: lifecycle canônico de capability
  com leitura compatível do boolean legado; onboarding passa a gravar
  `status=INSTALLED` sem alegar configuração ou operação.
- Auditorias paralelas de runtime/banco, arquitetura/domínios e produto
  consolidadas. P0 confirmados: Business Unit ausente, core modules com bypass
  de instalação, Industry Packs ainda representados por `seg-*`, RLS parcial e
  route-policy sem enforcement global.
- Testes direcionados: 21 pass, 1 integração ignorada por ambiente, 0 falhas.

## Próxima ação válida

Unificar a transação de apply do `DeploymentPlan` com o provisionamento ou
adotar outbox/state reconciliation formal; depois iniciar Business Units e
autorização deny-by-default.

## 2026-09-05 — checkpoint Deployment Plan inicial

- Motor backend determinístico e versionado criado.
- Endpoint autenticado de recomendação adicionado ao OpenAPI.
- Recomendação não grava nem provisiona; teste comprova zero writes.
- UI ganhou revisão real antes de salvar.
- Apply usa ID do plano e recusa respostas alteradas com HTTP 409.
- Idempotency key do cliente deixou de usar `Date.now()` e passou a derivar do
  plano revisado.
- Validação: backend completo 2.607 pass/8 skip, frontend completo 822 pass,
  lint/typecheck/build e OpenAPI verdes.

Estado: `NOT_FINAL_COMPLETE`.

## 2026-09-05 — checkpoint de persistência/revisão

- Tabela `deployment_plans` adicionada com escopo tenant/company, lifecycle,
  expiração, constraints, índices, RLS forçado e rollback.
- Draft idempotente, revisão explícita e aplicação registrada no backend.
- UI registra a revisão antes do provisionamento.
- Migration 173 validada; OpenAPI atualizado para 537 paths.
- Testes direcionados do incremento: backend 25/25 e frontend 7/7; builds,
  typechecks e lints verdes.
- Limite restante: apply e marcação `APPLIED` ainda não compartilham transação.

## 2026-09-05 — publicação e reconciliação do apply

- Frontend e API reconciliados no commit `c1af6bc1`; deployment Coolify da API
  `t82a8qjta14yxqksab9eba86` finalizado.
- Produção comprovou 173/173 migrations, `production:check` verde, cinco
  endpoints públicos críticos em 200 e proteção 401 no endpoint de plano.
- Lifecycle persistente ganhou `APPLYING` com ator e timestamp antes do
  provisionamento. Se o processo for interrompido, o estado não volta a uma
  falsa revisão concluída; o replay idempotente retoma o writer e finaliza como
  `APPLIED`.
- Rollback converte `APPLYING` para `REVIEWED` antes de remover o novo estado.
- Teste simula falha entre início e conclusão e comprova retomada: conjunto
  dirigido 17/17; typecheck, lint, build, migrations (174) e diff-check verdes.

## Próxima ação válida

Publicar o estado reconciliável e validar a migration 174 em produção. Em
seguida iniciar o núcleo de Business Units e enforcement deny-by-default sem
confundir unidade com empresa ou tenant.

## 2026-09-05 — Business Units core e deny-by-default inicial

- Migration 175 cria unidades e memberships de unidade, FKs compatíveis,
  constraints, índices, RLS forçado, grants mínimos e rollback.
- Criação de unidade é transacional e idempotente por empresa+código; o criador
  recebe membership `UNIT_ADMIN` na mesma transação.
- API mínima real: listar, criar e obter unidade. Todo o namespace é protegido
  por Route Policy encapsulada e falha fechado sem contrato explícito.
- Isolamento e RBAC: anônimo 401, empresa cruzada 403 e viewer write 403.
- Gates locais: 22/22 testes dirigidos, typecheck, lint, build, migrations 175,
  OpenAPI 539 e diff-check verdes. Suíte backend completa: 2.617 pass, 8 skip,
  zero falhas.

## Próxima ação válida

Aplicar e validar a migration 175 em produção. Depois incorporar
`allowedBusinessUnitIds` ao MembershipContext/JWT e propagar `businessUnitId`
primeiro em uma jornada operacional canônica, mantendo fallback compatível para
empresas com uma única unidade; paralelamente inventariar rotas legadas sem
Route Policy antes de qualquer enforcement global.

## 2026-09-05 — Business Units publicado e runtime-proven

- Commit `57933760` publicado pelo deployment `d4gxg27omwecwd4ltkao328m`.
- Runtime confirmou 175/175 migrations, zero pendências e production-check
  verde; cinco endpoints críticos responderam 200 e o namespace novo recusou
  acesso anônimo com 401.
- Prova RLS usou duas empresas reais dentro de transação revertida: a unidade
  temporária foi visível no escopo proprietário e invisível/não atualizável no
  segundo escopo (1/0/0). Nenhum dado de prova permaneceu no banco.

## Próxima ação válida

Incorporar `allowedBusinessUnitIds` ao contexto de membership e às sessões/JWT
sem ampliar permissões, com fallback compatível apenas para empresa de unidade
única. Depois propagar `businessUnitId` à primeira jornada operacional canônica
e inventariar/migrar as rotas legadas sem Route Policy para enforcement global.

## 2026-09-05 — contexto restritivo de Business Units

- Membership resolve apenas memberships de unidade `ACTIVE` dentro do tenant,
  empresa e usuário selecionados.
- Sessão e JWT carregam `allowedBusinessUnitIds`; divergência entre ambos
  invalida o token, e o contexto efetivo exige também membership viva.
- Login convencional e passkey usam o mesmo contrato. Sessões legadas recebem
  lista vazia e não ganham acesso implícito.
- Migration 176 adiciona o snapshot JSONB sem alterar dados existentes.
- Gates locais: 68/68 testes dirigidos, typecheck, build e validação das 176
  migrations verdes.

## Próxima ação válida

Executar suíte backend completa, commitar/publicar o incremento e aplicar a
migration 176 com rollback preparado e verificação pública. Em seguida propagar
`businessUnitId` na primeira jornada operacional canônica e produzir o
inventário versionado das rotas legadas sem Route Policy.

## 2026-09-05 — inventário runtime de Route Policy

- Hook Fastify passa a capturar cada método+caminho realmente registrado sem
  alterar autorização ou disponibilidade.
- Baseline comprovado: 1.115 rotas runtime, 7 com policy e 1.108 ainda sem
  contrato central; o total inclui `HEAD` automático.
- Teste fixa esses números e identifica tarefas como namespace operacional
  legado ainda descoberto.
- Enforcement global continua deliberadamente desligado até classificação e
  migração seguras, namespace por namespace.

## Próxima ação válida

Propagar `businessUnitId` pela jornada canônica de tarefas (criar, listar, ler,
alterar e excluir), com registros legados sem unidade preservados e registros
unit-scoped invisíveis fora da membership. Migrar o namespace `/api/tasks` para
Route Policy explícita e então atualizar o baseline do inventário. O deploy da
migration 176 ainda precisa ser concluído e provado na API de produção.

## 2026-09-05 — contexto de unidade publicado

- Deployment `o38hcd6mt6pm8hdpynkr5q3v` finalizado no SHA `56e70e4d`.
- Runtime saudável e no SHA esperado; migration 176 aplicada (176/176, zero
  pendências) e `production:check` aprovado.
- Cinco endpoints públicos críticos responderam 200 e Business Units manteve
  negação anônima 401.

## Próxima ação válida

Propagar `businessUnitId` pela jornada canônica de tarefas (criar, listar, ler,
alterar, excluir e operações em lote), preservando registros legados sem unidade
e negando registros unit-scoped fora da membership. No mesmo incremento,
migrar todas as rotas `/api/tasks` para Route Policy explícita e atualizar o
baseline 1.115/7/1.108 do inventário.

## 2026-09-06 — tarefas com escopo de unidade e Route Policy

- `/api/tasks` propaga o conjunto efetivo `allowedBusinessUnitIds` em listagem
  e operações bulk; o repositório retorna/muta somente registros legados sem
  unidade ou pertencentes a uma unidade permitida.
- Create/read/update/delete validam a unidade no backend contra a membership
  ativa. Alteração de unidade é recusada e bulk pré-valida todos os IDs antes
  de escrever, evitando efeitos parciais por mistura de unidades.
- Os oito métodos+caminhos de tarefas têm Route Policy explícita. O inventário
  permaneceu em 1.115 rotas e avançou de 7 para 15 cobertas, restando 1.100.
- O teste dirigido passou em 8/8; typecheck, lint, build e OpenAPI (539 paths)
  passaram. A suíte revelou uma corrida genuína no anti-replay Evolution; a
  reserva agora permanece até o TTL e os 22/22 testes Sofia passam.
- O preflight formal do Security Diff Scan foi executado com `tomli==2.2.1`
  verificado por SHA-256 e extraído somente em `/tmp`; nenhuma dependência do
  produto foi adicionada. TAC não estava conectado e a revisão foi sequencial.

## Próxima ação válida

Propagar `businessUnitId` pela jornada canônica de `/api/restaurant-tables`,
`/api/restaurant-orders` e `/api/restaurant-deliveries`, manter registros
legados company-wide preservados e negar referências cruzadas de unidade antes
de publicar o incremento. Em seguida retomar o próximo namespace P0/P1 ainda
pendente no inventário operacional.

## Próxima ação válida

Este incremento foi posteriormente publicado e provado em produção via o
fluxo oficial Coolify com rollback preservado. O próximo checkpoint
genuinamente incompleto passa a ser `gym-checkins`.

> Nota F0-B7: ponteiro histórico. `gym-checkins` saiu da v1 (D12) e não é trabalho pendente; a fila atual está em `PLANO-MESTRE.md`.

## Próxima ação válida

Publicar e provar o marketplace lifecycle em produção via Coolify oficial,
verificando `/api/version`, health e smoke anônimo das rotas de automations
antes de encerrar o checkpoint. Depois disso, selecionar o próximo P1 ainda
genuinamente incompleto no backlog persistido.

> Nota F0-B7: ponteiro histórico. O marketplace saiu da v1 (D12) e não é trabalho pendente; a fila atual está em `PLANO-MESTRE.md`.

## Próxima ação válida

Etapa concluída; a implantação e a prova produtiva de `Sofia` estão
registradas na seção `Sofia publicada e production-proven` abaixo.

## 2026-09-06 — Sofia governance matrix and BU-aware realtime session

- O realtime sideband de Sofia passou a carregar `role` e `businessUnitIds`
  autenticados na sessão e nas instruções do modelo.
- A sessão expõe uma matriz de governança real com `get_next_best_actions`,
  `get_tool_governance_matrix` e `create_task`, incluindo risco, aprovação,
  lifecycle e escopo de unidade.
- `create_task` agora preserva `businessUnitId` quando informado ou inferido de
  uma única unidade permitida e rejeita unidade fora do escopo autorizado.
- A suíte focada de Sofia passou com `42/42` testes, além de `typecheck`,
  `lint`, `build`, `db:migration:validate`, `openapi:validate` e
  `security:secrets`.

## Próxima ação válida

Etapa concluída; o deploy oficial via Coolify local e o smoke de leitura
produtivo estão documentados na seção `Sofia publicada e production-proven`.

## 2026-09-06 — industry packs publicados e production-proven

- O deploy oficial via Coolify local terminou para frontend e API no commit
  `fdbe4236c0dc426d7c6eed261d9278e76cf90447`.
- O runtime público confirmou `/api/version` no SHA publicado, health/live/
  ready 200 e 401 anônimo na rota operacional de onboarding.
- `production:check` dentro do novo container da API passou com apenas o
  warning esperado de `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
- O checkpoint de industry packs passa a ser considerado production-proven; o
  próximo checkpoint genuinamente incompleto é `Sofia`.

## Próxima ação válida

Propagar `businessUnitId` pela jornada canônica `/api/calendar` (agenda),
preservando eventos legados sem unidade e migrando todo esse namespace para
Route Policy explícita. Atualizar novamente o baseline do inventário antes de
qualquer enforcement global.

## 2026-09-06 — POS publicado e production-proven

- O diff POS permaneceu verde após a correção de tipagem:
  `typecheck`, `lint`, `build`, validação de migrations, secrets scan e o
  preflight formal de Security Diff Scan já estavam aprovados.
- A promoção oficial foi executada localmente via Coolify com
  `queue_application_deployment(...)` no host autorizado, sem SSH externo.
- O runtime final está no commit `03cfcb56e04f94d8026141daff2aa77c8025c133`;
  o novo container `ilpq1qfz496ec30yng1eg14g-053959927144` ficou saudável e o
  deployment terminou `finished`.
- Verificações pós-promoção: `production:check` ok, migrations `178/178`,
  `/api/version` 200, `/api/health` 200 e `GET /api/pos/register/current`
  sem sessão 401.
- O subconjunto POS/Route Policy permaneceu verde após a publicação.

## Próxima ação válida

Iniciar o próximo checkpoint: import fiscal por Business Unit, preservando o
contrato recém-publicado no POS e sem introduzir forks por nicho.

## 2026-09-06 — tarefas publicadas e production-proven

- Commits `08bc2006` e `ac586218` publicados; frontend e API convergiram para o
  SHA completo `ac586218831c9beb4351af481f7bf7fd7e09ee36`.
- Deployment API `t2oi57bd5h1xgrgrqtsx59lw` concluído por rolling update, com
  container anterior saudável até a drenagem.
- Novo container passou `production:check`; banco confirmou 176/176 migrations
  e zero pendências. Cinco verificações públicas consecutivas confirmaram o SHA.
- Health/live/ready responderam 200 e tarefas list/bulk recusaram acesso
  anônimo com 401 no novo runtime.

## Próxima ação válida

Propagar `businessUnitId` pela jornada canônica `/api/calendar` (criar, listar,
ler, alterar e excluir), preservando eventos legados sem unidade e negando
eventos unit-scoped fora da membership ativa. Migrar todos os métodos desse
namespace para Route Policy explícita e atualizar o baseline 1.115/15/1.100.

## 2026-09-06 — agenda com escopo de unidade

- O schema canônico de calendário aceita `businessUnitId` UUID sem criar tabela
  ou endpoint paralelo.
- Create/read/update/delete exigem membership ativa para eventos unit-scoped;
  eventos legados sem unidade continuam company-wide e a unidade é imutável.
- Listagem e verificação de conflito profissional carregam o mesmo conjunto
  efetivo de unidades ao filtro SQL, bloqueando leitura e inferência cruzadas.
- Os sete métodos+caminhos de `/api/calendar` possuem Route Policy explícita.
  O inventário avançou para 1.115/22/1.093.
- Gates: 50/50 testes relacionados, typecheck, lint, build, OpenAPI com 539
  paths e Security Diff Scan completo com zero achados reportáveis.

## Próxima ação válida

Publicar e provar o incremento de agenda em produção. Em seguida propagar
`businessUnitId` pela jornada canônica `/api/work-orders` e migrar todos os
métodos desse namespace para Route Policy explícita, preservando ordens legadas
sem unidade e atualizando o baseline 1.115/22/1.093.

## 2026-09-06 — agenda publicada e production-proven

- Commits `9841758f` e `078b4c37` publicados; frontend e API convergiram para
  `078b4c37e2e8418d967a1f8cf959be19fec8f726` por rolling deployment.
- API deployment `juwye3jci9gjf0wgu54mz5ym`: novo container passou
  `production:check`, 176/176 migrations e zero pendências antes da drenagem.
- Cinco verificações públicas consecutivas confirmaram o SHA; health/live/ready
  responderam 200 e GET/POST de calendário sem sessão responderam 401.

## Próxima ação válida

Propagar `businessUnitId` pela jornada canônica `/api/work-orders` (criar,
listar, ler, alterar e excluir), preservando ordens legadas sem unidade e
negando ordens unit-scoped fora da membership ativa. Migrar todos os métodos
desse namespace para Route Policy explícita e atualizar o baseline
1.115/22/1.093.

## Próxima ação válida

Publicar e provar este incremento em produção. Em seguida inventariar as rotas
operacionais remanescentes que precisam de unidade e propagar o mesmo contrato
para `/api/projects`, migrando todos os métodos desse namespace para Route
Policy explícita antes de aproximar o enforcement global deny-by-default.

## Próxima ação válida

Inventariar as rotas operacionais remanescentes que precisam de unidade e
propagar `businessUnitId` pela jornada canônica `/api/projects` (criar, listar,
ler, alterar e excluir), preservando projetos legados sem unidade e negando
projetos unit-scoped fora da membership ativa. Migrar todos os métodos desse
namespace para Route Policy explícita e atualizar o baseline 1.115/29/1.086.

## 2026-09-06 — inventário operacional e projetos com escopo de unidade

- O inventário classificou rotas operacionais P0/P1/P2 e separou explicitamente
  dados mestres company-wide; está persistido em
  `BUSINESS_UNIT_OPERATIONAL_ROUTE_INVENTORY.md`.
- `/api/projects` não existia no baseline. Foi criado como recurso canônico do
  `workspace.core`, com schema estrito, repositório compartilhado e OpenAPI real,
  sem tabela ou domínio paralelo.
- Create/list/read/update/delete preservam projetos sem unidade e exigem
  membership ativa para projetos unit-scoped; a unidade é imutável.
- Os sete métodos+caminhos de projetos têm Route Policy explícita. Como são
  rotas novas, o inventário correto avançou de 1.115/29/1.086 para
  1.122/36/1.086; o total descoberto não aumentou.
- Gates até este ponto: 56/56 testes dirigidos e de regressão, typecheck, lint,
  build, OpenAPI atualizado/validado com 541 paths, migration validation
  (176 arquivos) e secret scan.
- A suíte monolítica reproduziu somente as sete limitações ambientais conhecidas
  (cinco `spawnSync EPERM` e dois testes dependentes de egress), parou de emitir
  progresso e foi encerrada pelo limite controlado de 240 segundos (`exit 124`).
  Nenhum teste foi alterado ou mascarado e a suíte integral não é declarada verde.
- O frontend passou typecheck e compilou 1.996 módulos/Vite/PWA; somente a etapa
  de prerender falhou porque o sandbox recusou `listen 0.0.0.0:4179` com
  `EPERM`. O bundle compilado não apresentou regressão da matriz compartilhada,
  mas o build completo local não é declarado verde.

## Próxima ação válida

Publicar e provar o incremento de projetos em produção. Em seguida propagar
unidade pelo domínio canônico de estoque:
inventariar `/api/inventory` e movimentos, definir produto company-wide versus
saldo por unidade, migrar as rotas aplicáveis para Route Policy e provar que
nenhum saldo ou movimento de outra unidade pode ser lido, inferido ou mutado.

## 2026-09-06 — projetos publicados e production-proven

- Commits `f9ff48b4` e `63626b01` publicados; frontend e API convergiram para
  `63626b01f87122ded046ea638ad21ffb8f2ac39c` e permaneceram saudáveis.
- API deployment `awa8medhjy1avjq2uglpnob5`: novo container passou
  `production:check`, confirmou 176/176 migrations e drenou a imagem anterior
  somente depois de ficar saudável.
- Cinco verificações públicas consecutivas confirmaram o SHA; health/live/ready
  responderam 200 e GET/HEAD/POST de projetos sem sessão responderam 401.
- Nenhuma migration, alteração manual de container ou escrita de dados reais
  ocorreu; rollback imediato permanece na imagem `d7ed003b`.

## Próxima ação válida

Propagar Business Unit pelo domínio canônico de estoque. Primeiro auditar o
contrato real de `/api/inventory`, produtos e `inventory_stock_movements` para
definir produto company-wide versus saldo/movimento por unidade sem quebrar o
ledger existente. Depois implementar escopo, Route Policies e testes de
isolamento que impeçam leitura, inferência ou mutação de saldo de outra unidade,
atualizando o baseline 1.122/36/1.086 com os números runtime efetivos.

## 2026-09-06 — estoque canônico com saldo por Business Unit

- Auditoria e arquitetura: `INVENTORY_BUSINESS_UNIT_SCOPE.md`.
- Produto continua mestre company-wide; migration 177 criou saldo por unidade
  e estendeu o ledger sem reescrever o histórico.
- Movimento manual atualiza saldo unitário, agregado e ledger na mesma transação.
- Produto e movimentos projetam somente unidades permitidas; unidade forjada é
  negada e snapshot vazio não vira acesso global após existir uma unidade.
- Route Policy explícita cobre produtos, inventário genérico e movimentos.
  Baseline runtime medido: 1.122/53/1.069.
- Gates: 46/46 dirigidos, 25/25 focal final, typechecks, lint, build, OpenAPI
  541 paths, migration validation 177 e Security Diff Scan sem achados.
- PostgreSQL 16 descartável provou 177/177 migrations e cenário real A/B:
  saldos 7/2 isolados, forja read/write 403 e ledger agregado 0→7→9 íntegro.
- O gate final repetiu 25/25 testes focais após a revisão de autorização,
  secret scan, typechecks, backend build e frontend build completo com 1.996
  módulos e prerender. O prerender precisou apenas sair do sandbox para abrir a
  porta local 4179; nenhuma dependência ou código foi alterado por isso.
- A suíte monolítica continua sem alegação verde: reproduziu cinco `spawnSync
  EPERM` e dois casos dependentes de egress já conhecidos, e foi encerrada pelo
  limite controlado de 240 segundos. Os dois casos de egress foram reproduzidos
  isoladamente (9 pass/2 fail); nenhum teste foi enfraquecido ou mascarado.

## Próxima ação válida

Propagar `businessUnitId` pelo núcleo transacional do PDV
(`/api/pos`: caixa, vendas, cancelamento/estorno e efeitos de estoque), preservar
caixas/vendas legados e migrar todos os métodos do namespace para Route Policy
explícita antes de abordar importação fiscal por unidade.

## 2026-09-06 — estoque por unidade publicado e production-proven

- Commits `ce13bb43` e `0cb37395` publicados; frontend e API convergiram no SHA
  completo `0cb373951612544fa479cb8f50f92c8f7e995a80`.
- Deployments Coolify API `XdKZ1koMeiNVUGdtSW3FZ9sV` e frontend
  `8OyrKwJqciEMn10Lo99HsEA6` terminaram com containers saudáveis e handoff
  ordenado; a API anterior só foi drenada depois da saúde da nova imagem.
- `production:check` PASS e banco em 177/177 migrations, zero pendentes. Cinco
  leituras públicas consecutivas confirmaram o SHA; health/live/ready 200.
- GET/HEAD/POST de movimentos e GET/POST de produtos sem sessão retornaram 401.
  A verificação pública foi read-only e não criou saldo ou movimento real.

## Próxima ação válida

Propagar `businessUnitId` pelo núcleo transacional do PDV (`/api/pos`: caixa,
vendas, cancelamento/estorno e efeitos de estoque), preservar caixas/vendas
legados e migrar todos os métodos do namespace para Route Policy explícita antes
de abordar importação fiscal por unidade.

## 2026-09-06 — POS com escopo de unidade e Route Policy explícita

- `/api/pos` passou a carregar `businessUnitId` em caixa, vendas,
  cancelamento/estorno e movimentos de caixa, preservando registros legados
  sem unidade.
- O repositório POS agora preserva compatibilidade com registros `NULL` e
  propaga a unidade nos efeitos de idempotência, estoque e financeiro.
- Todos os métodos POS e POS-advanced migraram para Route Policy explícita.
  O inventário runtime medido ficou em 1.122 rotas, 79 com policy e 1.043 sem
  policy.
- Testes direcionados aprovados: `pos-business-unit-authorization`,
  `pos-core`, `pos-database-repository` e `route-policy-inventory`.
- O preflight formal do Security Diff Scan segue bloqueado pelo host Python
  3.10 sem `tomllib`/`tomli`; a revisão de segurança foi mantida no diff local
  e nos testes direcionados, sem adicionar dependência de produção.

## 2026-09-06 — importação fiscal com escopo de unidade

- O endpoint `POST /api/fiscal/imports/received-nfe` passou a exigir escopo de
  Business Unit quando o tenant já possui unidades ativas, preservando o
  legado apenas para empresas ainda sem unidades.
- O contrato de importação agora transporta `businessUnitId` até o repositório
  fiscal e escreve o movimento/ledger com `business_unit_id`,
  `previous_unit_stock` e `resulting_unit_stock` quando aplicável.
- O ledger de importação fiscal ganhou a coluna `business_unit_id` e índices de
  consulta por unidade, sem alterar a unicidade histórica do `accessKey` por
  empresa.
- Route Policy explícita foi registrada para a rota fiscal de importação.
- Testes direcionados de fiscal importação, boundary de módulo e inventário de
  Route Policy verdes: 44/44.

## Próxima ação válida

Propagar `businessUnitId` para a jornada fiscal/importação que consome POS e
inventário, mantendo compatibilidade com legado sem unidade, e então continuar
a migração das rotas operacionais restantes por namespace.

## 2026-09-06 — importação fiscal por Business Unit publicada e verificada

- Commit `5a0034bf97799548e0ace9b59cdf906e53a05ef4` está publicado no runtime
  de produção via Coolify local.
- Frontend e API foram promovidos pela fila oficial do Coolify e terminaram em
  `finished`: frontend `v73igu4zbp31v7pirznx560o`, API
  `0d8c3b43-459b-4cda-8a64-648a5533ed6f`.
- O container novo da API ficou saudável em
  `ilpq1qfz496ec30yng1eg14g-061121590767`; o frontend saudável em
  `lplf1bpjzgj7rb5ksyp6c1p3-060950443358`.
- `node dist/scripts/production-check.js` e
  `node dist/api/src/database/migration/status.js` passaram dentro do runtime.
- Smoke público confirmado sem escrita: `/api/version`, `/api/health`,
  `/api/live` e `/api/ready` retornaram HTTP 200; import fiscal anônimo
  retornou 401 `AUTH_REQUIRED`.

## Próxima ação válida

Selecionar o próximo checkpoint de maior prioridade do backlog persistido e
continuar a partir dele, sem reexecutar o que já foi produzido e publicado.

## 2026-09-06 — checkpoint selecionado: tracking de campo com Route Policy explícita

- Próximo trabalho P0/P1 escolhido a partir do backlog persistido:
  migrar o namespace `/api/tracking/field/*` para Route Policy explícita,
  mantendo o contrato atual de tenant/company e o comportamento legível dos
  convites/consentimentos/sessões, antes de ampliar qualquer particionamento.
- Motivação: é a maior superfície operacional ainda sem enforcement central
  registrado no inventário, com impacto direto em deny-by-default e em
  isolamento de tenant.
- A implementação será auditada primeiro em código e contratos reais, depois
  validada por teste e produção como os checkpoints anteriores.

## Próxima ação válida

Auditar o namespace `/api/tracking/field/*` e registrar Route Policy explícita
para todos os métodos+caminhos, atualizando o inventário de rotas e provando o
runtime em produção sem escrita de dados empresariais.

## 2026-09-06 — tracking de campo com Route Policy explícita

- O namespace `/api/tracking/field/*` agora registra Route Policy explícita
  para todos os métodos+caminhos operacionais, com exceção pública restrita ao
  preview já legado.
- O inventário foi atualizado para `1.122/96/1.026`, e os testes dirigidos do
  checkpoint passaram.
- Gates locais concluídos: `typecheck`, `lint`, `build` e `git diff --check`
  verdes.
- A revisão de segurança do diff foi documentada em
  `SECURITY_DIFF_SCAN_FIELD_TRACKING_2026-09-06.md`.

## Próxima ação válida

Publicar este incremento em produção pelo mecanismo local comprovado, verificar
`/api/version` e o smoke público, e então escolher o próximo checkpoint de
maior prioridade remanescente do backlog persistido.

## 2026-09-06 — tracking de campo publicado e production-proven

- O checkpoint de Route Policy explícita para `/api/tracking/field/*` foi
  publicado por Coolify local no commit `266c39c6d680901ea4a6efc541bbb7d8ca588110`.
- O runtime novo da API ficou saudável e exposto em produção; o frontend
  convergiu para o mesmo SHA do branch sem intervenção manual.
- Verificações produtivas concluídas: `production:check` ok, migrations
  `179/179`, `/api/version` 200 com o SHA novo, `/api/health`, `/api/live` e
  `/api/ready` 200, e a importação fiscal anônima continuou recusada com 401.
- O rollback imediato ficou preservado na imagem anterior da API
  `5a0034bf97799548e0ace9b59cdf906e53a05ef4`.

## Próxima ação válida

Selecionar o próximo checkpoint de maior prioridade do backlog persistido,
preferindo o namespace operacional/canonizado com maior impacto residual de
deny-by-default, e começar pela auditoria real de código e contratos.

Checkpoint seguinte selecionado: auditar e migrar `workshop-inspections` para
Business Unit scope com Route Policy explícita, preservando o veículo como dado
mestre compartilhado e a execução como jornada unit-scoped.

## 2026-09-06 — workshop-inspections em validação local

- O contrato canônico de `workshop-inspections` passou a admitir
  `businessUnitId` opcional, preservando registros legados company-wide e
  mantendo o veículo como dado mestre compartilhado.
- O namespace `/api/workshop-inspections` foi colocado sob escopo de Business
  Unit no handler e recebeu Route Policy explícita para todos os métodos
  canônicos.
- A suíte focal de validação, autorização e inventário de Route Policy ficou
  verde; os gates locais `test`, `typecheck`, `lint`, `build`,
  `db:migration:validate`, `security:secrets` e `git diff --check` também
  passaram.
- O inventário medido agora fica em `1.122/110/1.012`, refletindo sete
  políticas explícitas adicionais sem alterar o total de rotas registradas.

## Próxima ação válida

Publicar o incremento de `clinic-encounters` pelo mecanismo local comprovado,
verificar o runtime em produção sem escrita empresarial e, em seguida,
selecionar o próximo checkpoint P1 remanescente do backlog persistido.

## 2026-09-06 — workshop-inspections publicado e production-proven

- Commits publicados: `cca1d448` (contrato funcional) e `2e3cb96b`
  (evidências locais).
- Deployments Coolify oficiais concluídos: frontend
  `lplf1bpjzgj7rb5ksyp6c1p3-075320688019` e API
  `ilpq1qfz496ec30yng1eg14g-075655472393`, ambos `finished`.
- Frontend e API convergiram para o SHA completo `2e3cb96b1bf6a02ce05154afae32cfe6843d45a8`.
- `production:check` no container novo da API: `ok=true`; `validate.js` e
  `check-production-image.js` aprovados. Único warning esperado:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
- Banco em `179/179` migrations, `pending=0`.
- `GET /api/version`, `/api/health`, `/api/live` e `/api/ready` responderam
  HTTP 200 com o build `2e3cb96b1bf6a02ce05154afae32cfe6843d45a8`.
- `GET /api/workshop-inspections` sem sessão respondeu HTTP 401 com
  `AUTH_REQUIRED`, sem escrita empresarial.

## 2026-09-06 — purchases publicado e production-proven

- O checkpoint de `purchases` com Business Unit scope e Route Policy explícita
  foi publicado por Coolify local no commit
  `d6760f29c34672d2422cfe5283641d407f81f79e`.
- O runtime novo da API ficou saudável e exposto em produção; o frontend
  convergiu para o mesmo SHA do branch sem intervenção manual.
- Verificações produtivas concluídas: `production:check` ok, migrations
  `179/179`, `/api/version` 200 com o SHA novo, `/api/health`, `/api/live` e
  `/api/ready` 200, e `GET /api/purchases` anônimo 401.
- O rollback imediato ficou preservado na imagem anterior da API
  `266c39c6d680901ea4a6efc541bbb7d8ca588110`.

## Ledger consolidado de checkpoints concluídos

- `tasks` → `ac586218` / `08bc2006`
- `calendar` → `078b4c37` / `f7b61673`
- `projects` → `63626b01` / `f9ff48b4`
- `inventory` → `0cb37395` / `ce13bb43`
- `POS` → `03cfcb56` / docs de evidência publicados em seguida
- `fiscal import by BU` → `5a0034bf` / docs de evidência publicados em seguida
- `purchases` → `d6760f29` / `a9897225`
- `workshop-inspections` → `cca1d448` / `2e3cb96b`

## Próxima ação válida

O checkpoint `gas-water` já foi publicado e provado em produção; o próximo
P1 genuinamente pendente da fila persistida passa a ser `gym-checkins`, sem
recomeçar nem duplicar o que já foi concluído.

> Nota F0-B7: ponteiro histórico. `gym-checkins` saiu da v1 (D12) e não é trabalho pendente; a fila atual está em `PLANO-MESTRE.md`.

## Próxima ação válida

O próximo checkpoint genuinamente incompleto do backlog reconciliado é
`marketplace lifecycle`.

> Nota F0-B7: ponteiro histórico. O marketplace saiu da v1 (D12) e não é trabalho pendente; a fila atual está em `PLANO-MESTRE.md`.

## 2026-09-06 — tracking/field production-proven

- O namespace `/api/tracking/field/*` já estava protegido por Route Policy
  explícita e permanece production-proven nos commits `08bf16d3`, `266c39c6`
  e `0fc93801`.
- O inventário runtime manteve a cobertura do namespace em `1.122 / 189 / 933`
  após a reconciliação dos checkpoints completados.
- O backlog e os demais documentos de missão passam a tratar `tracking/field`
  como checkpoint concluído, não como próxima ação.

## 2026-09-06 — Sofia publicada e production-proven

- Commit funcional `3cef1578` passou a rodar em produção após o docs push
  `047f42b2`; o deployment oficial foi enfileirado pelo Coolify local com UUID
  `nsob47wx5hijvcrw2nutfccq`.
- Novo container da API: `ilpq1qfz496ec30yng1eg14g-154114351463`,
  imagem `ilpq1qfz496ec30yng1eg14g:047f42b2c0b611fe71404207ec7c965969b3f19b`,
  saudável. O frontend permaneceu saudável na mesma revisão do branch.
- `production:check` dentro do runtime da API: `ok=true`; validação de
  migration e imagem aprovadas. Único warning esperado:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
- Banco em `180/180` migrations, `pending=0`.
- `GET /api/version`, `/api/health`, `/api/live` e `/api/ready` responderam
  HTTP 200 com o build `047f42b2c0b611fe71404207ec7c965969b3f19b`.
- `POST /api/sofia/realtime/calls` sem sessão respondeu HTTP 401 com
  `AUTH_REQUIRED`; nenhum texto real foi enviado e nenhum provider foi acionado.
- A matriz de governança de Sofia, com `get_next_best_actions`,
  `get_tool_governance_matrix` e `create_task`, fica agora documentada como
  contrato produtivo com escopo de papel e Business Unit.

## Próxima ação válida

Auditoria final independente e closeout da missão; não há mais checkpoint
P0/P1 de produto pendente após Sofia.

## 2026-09-06 — auditoria final encontrou e corrigiu contrato de workspace_records

- A auditoria independente detectou que a constraint `chk_workspace_records_resource`
  ainda não listava `projects`, embora o catálogo runtime já o expusesse como
  recurso canônico.
- A correção foi feita por uma migration aditiva nova
  `20260906050000_workspace_records_projects.sql` com down compatível.
- O contrato afetado voltou a passar em teste dedicado e a suíte backend
  completa concluiu `411/418` arquivos com `2,697/2,706` testes aprovados/skip.

## 2026-09-06 — fechamento independente da missão

- A auditoria final foi repetida contra o estado real do repositório, runtime e
  documentação persistida.
- O fix contratual foi publicado em `e662d5cb` e o deployment oficial via
  Coolify convergiu para a imagem completa `e662d5cb197b66553623242f2a8faec58fe26e7a`.
- O runtime de produção reporta `181/181` migrations, `pending=0`, e
  `production:check` verde.
- `GET /api/version` confirma o build publicado; `GET /api/health`,
  `/api/live` e `/api/ready` retornam 200.
- `POST /api/sofia/realtime/calls` com SDP válido e sem sessão retorna
  `401 AUTH_REQUIRED`, preservando o gate de autorização.
- Não restou checkpoint P0/P1 genuinamente incompleto após a reconciliação do
  ledger; o estado válido final é o encerramento auditável da missão.

## 2026-09-06 — convergence of ca514b5b production deployment

- O frontend já estava convergido no SHA `ca514b5bf73ce1f0300f503a0bc63a1002745885`;
  a API foi reenfileirada pelo helper nativo `queue_application_deployment(...)`
  no Coolify local e chegou ao mesmo SHA em produção.
- O deployment `e9pxwx83tyi9116dmve9sab8` atingiu `finished`; o novo container
  da API `ilpq1qfz496ec30yng1eg14g-200922599215` ficou saudável e o runtime
  público passou a reportar `build=ca514b5bf73ce1f0300f503a0bc63a1002745885`.
- `production:check` no novo container passou; `db:migration:status` reportou
  `184/184` migrations aplicadas e `pending=0`.
- Verificações públicas não mutantes ficaram verdes: `/api/version`, `/api/health`,
  `/api/live` e `/api/ready` responderam 200, enquanto `/api/tasks`,
  `/api/tasks/bulk` e `/api/pos/register/current` sem sessão responderam 401.

## Próxima ação válida

Iniciar a auditoria independente de tenant / RLS / grants por tabela, com prova
adversarial e sem tocar dados reais de clientes.

## 2026-09-06 — live PostgreSQL catalog snapshot for RLS/grants

- O runtime da API em produção foi consultado como `dz23_app` com
  `DATABASE_URL` real, sem imprimir o valor do segredo, e sem `tenant_id` ou
  `company_id` previamente setados na sessão introspectiva.
- O catálogo público tem 172 tabelas, 69 com RLS ativo e forçado, e 103 sem
  policy explícita.
- Foi gerado o artefato versionado
  `docs/dz23-transformation/RLS_TENANT_CLASSIFICATION_2026-09-06.md` com
  snapshot tabela a tabela, incluindo heurística de escopo e grants do papel
  `dz23_app`.
- O próximo passo é usar esse snapshot para decidir o primeiro gap de
  hardening realmente verificável, sem reabrir checkpoints de produto já
  production-proven.

## 2026-09-06 — core membership / BU contracts rechecked

- A suíte focada `business-units-migration-contract`, `membership-context-integration`,
  `tenant-runtime-enforcement` e `business-units-routes` passou `25/25`.
- O resultado reforça que o núcleo de membership/Business Units hoje está
  guardado principalmente por contrato de aplicação e não por RLS de tabela;
  isso continua classificado para auditoria, mas sem regressão funcional
  imediata.

## 2026-09-06 — isolated backup restore drill proved on current backup set

- O conjunto de backup local `20260906T062302Z` foi validado e restaurado em
  um container PostgreSQL isolado, com rede e volume temporários sem portas
  publicadas.
- O dump custom-format exigiu o image family PostgreSQL 18; o primeiro replay
  em PostgreSQL 16 falhou com incompatibilidade de formato, e essa diferença
  ficou registrada como evidência de compatibilidade do backup.
- As contagens restauradas confirmaram `schema_migrations=179`,
  `public_tables=172`, `policy_count=69`, `rls_enabled_tables=61`,
  `rls_forced_tables=61` e os demais contadores críticos listados em
  `RESTORE_DRILL_2026-09-06.md`.
- Os recursos temporários do drill foram limpos, inclusive o primeiro
  container/volume/rede falhos da tentativa inicial.
- O próximo passo de DR era provar ou documentar a capacidade de backup
  off-site usando infraestrutura já autorizada/configurada. O verificador
  hardened `ops/backup/dz23-backup-offsite-restic` agora está alinhado com o
  bundle atual de seis artefatos; a ativação real continua dependente de
  repository/credentials off-site já autorizados e ainda não provisionados
  nesta sessão.

## Próxima ação válida

Prosseguir com a auditoria de superfície Coolify/Traefik e a classificação de
QA/integrations, enquanto a capacidade off-site permanece preparada porém sem
credenciais/repositório externos provisionados.

## 2026-09-06 — Coolify/Traefik exposure audit

- A rota alternativa autorizada `https://painel-coolify.exemplo.invalid/login` responde
  HTTP 200 e segue sendo o caminho seguro de login do painel.
- A superfície atual ainda expõe `coolify` em `0.0.0.0:8000->8080/tcp` e o
  proxy em `0.0.0.0:80`, `0.0.0.0:443` e `0.0.0.0:8080`.
- Não foi aplicada restrição de firewall/allowlist nesta rodada porque a
  política de acesso estável do operador ainda não foi comprovada nesta
  sessão; o próximo passo seguro é documentar o allowlist/VPN autorizado antes
  de qualquer endurecimento de porta.

## 2026-09-06 — public QA smoke refreshed

- `npm run smoke:public:safe` passou 8/8 no runtime real:
  `/api/health`, `/api/live`, `/api/ready`, `/api/version`,
  `/api/billing/plans`, signup seguro, convite de field-team e sanitização do
  retorno de checkout Woovi.
- `npm run smoke:version` confirmou o build público `ca514b5bf73c` e aceitou o
  avanço apenas documental do repositório local.
- `npm run smoke:tls` passou 3/3 para `www.dz23.com.br`, `dz23.com.br` e
  `api.dz23.com.br`.
- `npm run smoke:public` passou 25/25, incluindo rotas de marketing, app,
  API, CORS e a guarda de licença autenticada com 401 para anônimo.

## 2026-09-06 — authenticated QA contract dry-run

- `npm run smoke:e2e:users -- --dry-run` validou a configuração segura do
  smoke autenticado sem executar browser real: a base pública está correta e
  os campos sensíveis continuam vindo de ambiente protegido.
- `npm run smoke:e2e:prod -- --dry-run` confirmou o mesmo ponto para o wrapper
  de produção do Playwright: host/base URLs corretos, credenciais ausentes e
  nenhum browser foi iniciado.
- O wrapper autenticado real permanece bloqueado somente pela ausência de
  `E2E_ADMIN_PASSWORD`, `E2E_TEST_PASSWORD` e pelos arquivos/vars de smoke
  autenticado exigidos pelo contrato.
- `AUTH_SMOKE_*` fail-closed também sem executar a chamada de rede quando o
  e-mail/senha/checkout confirm não estão presentes.
