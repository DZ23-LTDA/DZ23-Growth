# Deployment status

## POS/fiscal RLS hardening — 2026-09-06

- Commit published: `f6c81ac08046810ef8e3b61cc0e64a0cf8db0d69`.
- Coolify queue UUIDs: API `ot5vhwt5rfsn7hkqw73dj9cf`; frontend
  `k1hsdjl6dwagei0fbhumgcgj`.
- New containers healthy on the published SHA:
  - API `ilpq1qfz496ec30yng1eg14g-185523355716`
  - frontend `lplf1bpjzgj7rb5ksyp6c1p3-184903779132`
- Rollback preserved during rollout:
  - API previous container `ilpq1qfz496ec30yng1eg14g-165154848500` remained
    healthy until drain and is the immediate rollback image.
  - Frontend previous container remained healthy until drain; the rollout
    completed without mutating production data.
- Queue reached terminal state `finished` for both deployments.
- Public smoke via local reverse proxy:
  - `https://api.dz23.com.br/api/version` -> 200, build
    `f6c81ac08046810ef8e3b61cc0e64a0cf8db0d69`
  - `https://api.dz23.com.br/api/health` -> 200
  - `https://api.dz23.com.br/api/live` -> 200
  - `https://api.dz23.com.br/api/ready` -> 200
  - `https://dz23.com.br/` -> 308 redirect to `https://www.dz23.com.br/`
  - `https://www.dz23.com.br/` -> 200
  - `https://app.dz23.com.br/` -> 200
- In-container `production:check` on the new API image:
  - `ok=true`
  - `validate.js` passed
  - `check-production-image.js` passed
  - only expected warning: `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`

## ca514b5b production convergence — 2026-09-06

- Commit published: `ca514b5bf73ce1f0300f503a0bc63a1002745885`.
- The frontend was already serving the same SHA; only the API needed a fresh
  queue entry through Coolify's native `queue_application_deployment(...)`
  helper.
- Coolify deployment UUID: `e9pxwx83tyi9116dmve9sab8`; terminal state
  `finished`.
- New API container: `ilpq1qfz496ec30yng1eg14g-200922599215`, image
  `ilpq1qfz496ec30yng1eg14g:ca514b5bf73ce1f0300f503a0bc63a1002745885`,
  healthy.
- Rollback preserved during rollout:
  - previous API container `ilpq1qfz496ec30yng1eg14g-195510997788` remained
    healthy until drain and is the immediate rollback image.
- Runtime checks after convergence:
  - `production:check` on the new API container: `ok=true`
  - `db:migration:status`: `184/184` migrations applied, `pending=0`
  - `GET /api/version` -> 200, build `ca514b5bf73ce1f0300f503a0bc63a1002745885`
  - `GET /api/health` -> 200
  - `GET /api/live` -> 200
  - `GET /api/ready` -> 200
  - anonymous `GET /api/tasks`, `GET /api/tasks/bulk`,
    `GET /api/pos/register/current` -> 401

- Baseline commit desta missão: `ce69c769`.
- Incrementos publicados: `7b4dd99c`, `c1af6bc1` e `1ca2b38a`.
- Runtime intermediário validado em 2026-09-05: frontend e API no commit completo
  `c1af6bc14df7e7a7cfb98011d5d0f785635a7964`, ambos saudáveis.
- Deployment explícito da API base: `t82a8qjta14yxqksab9eba86`; deployment da
  reconciliação: `lgm905omdxpxgffho65p24y9`; ambos `finished`.
- Runtime final validado: frontend e API no commit completo
  `1ca2b38a5fb0e06f9253b397d61b0795318d2acd`, ambos saudáveis.
- Banco: 174 migrations aplicadas, zero pendentes; lifecycle reconciliável de
  `deployment_plans` presente.
- `production:check` aprovado. Health, live, ready, version e billing plans
  retornaram HTTP 200; o novo endpoint de plano recusou sessão ausente com 401.
- Rollback preservado na imagem anterior `c75408c0`; a migration publicada é
  aditiva e possui down migration.
- A imagem anterior `c1af6bc1` permanece como rollback imediato; o down da
  migration converte `APPLYING` para `REVIEWED` antes de remover as colunas.

## Current consolidated state

- Tracking/field is production-proven in Coolify on the committed proof line
  `08bf16d3` → `266c39c6` → `0fc93801`.
- Industry Packs are production-proven in Coolify on commit
  `fdbe4236c0dc426d7c6eed261d9278e76cf90447`.
- Sofia is production-proven in Coolify on commit `047f42b2c0b611fe71404207ec7c965969b3f19b` after the governance-matrix rollout from `3cef1578`.
- No remaining genuinely incomplete operational checkpoint remains in the P0/P1 product queue; the remaining work is independent final audit and closeout.
- Final independent audit on 2026-09-06 found one real contract defect in the
  latest `workspace_records` resource constraint: `projects` was missing from
  `chk_workspace_records_resource`. The additive fix was committed as
  `e662d5cb` and deployed through the local Coolify queue. Production runtime
  now reports build `e662d5cb197b66553623242f2a8faec58fe26e7a`, `181/181`
  migrations applied, `pending=0`, `production:check` green, public
  `/api/health`/`/api/live`/`/api/ready` at 200, and anonymous Sofia realtime
  access still denied with `AUTH_REQUIRED` on a valid SDP request.

Estado: `NOT_FINAL_COMPLETE`.

## Business Units — 2026-09-05

- Commit funcional: `57933760d2fcdfdbf31d7d7177ffa5596f90d3c4`.
- Deployment API: `d4gxg27omwecwd4ltkao328m`, `finished`.
- Frontend e API saudáveis no mesmo SHA funcional.
- Banco: 175/175 migrations, zero pendentes; `production:check` aprovado.
- Health, live, ready, version e billing plans: HTTP 200.
- `/api/business-units` sem sessão: HTTP 401.
- Prova PostgreSQL transacional entre duas empresas reais: leitura própria 1,
  leitura cruzada 0, update cruzado 0; transação integralmente revertida.
- Rollback: imagem anterior `1ca2b38a`; down migration remove memberships antes
  das unidades e então a função de integridade, sem tocar dados empresariais
  preexistentes.

## Contexto de unidade e inventário de rotas — 2026-09-05

- Commits publicados: `5d8a7058` (membership/sessão/JWT) e `56e70e4d`
  (inventário runtime de Route Policy).
- Deployment API: `o38hcd6mt6pm8hdpynkr5q3v`, `finished` no SHA completo
  `56e70e4dee11c3ae5c62f386f9c899828b7c07b8`.
- Container saudável; imagem anterior `57933760` preservada como rollback.
- Banco: 176/176 migrations, zero pendentes; migration 176 é aditiva e seu down
  remove apenas o snapshot de unidades das sessões.
- `production:check`: PASS. Health, live, ready, version e billing plans: 200.
  `/api/business-units` anônimo: 401.

## Tarefas com unidade e Route Policy — 2026-09-06

- Commits publicados: `08bc2006` (escopo de unidade/Route Policy) e
  `ac586218` (correção anti-replay e evidências).
- Frontend implantado automaticamente; API implantada pelo mecanismo oficial
  de fila do Coolify no deployment `t2oi57bd5h1xgrgrqtsx59lw`.
- Frontend e API saudáveis na imagem completa
  `ac586218831c9beb4351af481f7bf7fd7e09ee36`; a imagem anterior da API
  `56e70e4d` foi preservada como rollback durante todo o rolling deploy.
- `production:check`: PASS. Banco: 176/176 migrations, zero pendentes.
- Cinco leituras públicas consecutivas de `/api/version` retornaram apenas o
  novo SHA após a drenagem. Health/live/ready: 200; `/api/tasks` e
  `/api/tasks/bulk` sem autenticação: 401.
- Não houve migration nem escrita de dados empresariais neste incremento.

## Agenda com unidade e Route Policy — 2026-09-06

- Commits publicados: `9841758f` (contrato funcional) e `078b4c37`
  (evidências locais).
- Deployments Coolify: frontend `o4x996xifrjnt6oxqhx7qkxh`; API
  `juwye3jci9gjf0wgu54mz5ym` pelo mecanismo oficial de fila.
- Frontend e API saudáveis na imagem completa
  `078b4c37e2e8418d967a1f8cf959be19fec8f726`; imagens anteriores
  `180622a4`/`ac586218` permaneceram saudáveis até a drenagem e formam o
  rollback imediato.
- `production:check`: PASS. Banco: 176/176 migrations, zero pendentes.
- Cinco leituras consecutivas de `/api/version` retornaram somente o novo SHA.
  Health/live/ready: 200; GET e POST `/api/calendar` sem autenticação: 401.
- Nenhuma migration, alteração manual de container ou escrita de dados
  empresariais ocorreu neste incremento.

## Projetos canônicos com unidade e Route Policy — 2026-09-06

- Commits publicados: `f9ff48b4` (contrato funcional e inventário) e
  `63626b01` (evidências locais).
- Deployments convergiram frontend e API para a imagem completa
  `63626b01f87122ded046ea638ad21ffb8f2ac39c`; API pelo deployment oficial
  `awa8medhjy1avjq2uglpnob5` em rolling update.
- A imagem API anterior `d7ed003b` permaneceu saudável até a drenagem e é o
  rollback imediato; não houve migration nem escrita de dados empresariais.
- `production:check`: PASS. Banco: 176/176 migrations, zero pendentes.
- Cinco leituras públicas consecutivas de `/api/version` retornaram o novo SHA.
  Health/live/ready: 200; GET, HEAD e POST `/api/projects` sem sessão: 401.
- Frontend e API estavam simultaneamente saudáveis no mesmo SHA após o handoff.

## Estoque por Business Unit — 2026-09-06

- Commits publicados: `ce13bb43` (implementação, migration e testes) e
  `0cb37395` (arquitetura, decisões e evidências locais).
- Deployments Coolify oficiais: API `XdKZ1koMeiNVUGdtSW3FZ9sV` e frontend
  `8OyrKwJqciEMn10Lo99HsEA6`, ambos `finished` no SHA completo
  `0cb373951612544fa479cb8f50f92c8f7e995a80`.
- O novo container da API ficou saudável antes da drenagem de `63626b01`; o
  frontend convergiu depois, também saudável. A imagem anterior continua sendo
  o rollback de aplicação compatível com o schema aditivo.
- `production:check` PASS; banco 177/177 migrations, zero pendentes. Cinco
  leituras públicas consecutivas de `/api/version` retornaram somente o novo
  SHA; health/live/ready responderam 200.
- GET/HEAD/POST de movimentos e GET/POST de produtos sem sessão responderam
  401. Dashboard respondeu 200 e `/inventory`/`/pos` mantiveram seus redirects
  públicos esperados. Nenhuma escrita empresarial foi usada na prova pública.
- Rollback de schema é permitido somente antes de existir dado unitário. Depois
  disso o down migration recusa perda silenciosa; rollback de aplicação deve
  preservar a migration aditiva e reutilizar a imagem `63626b01`.
- Gate pré-deploy cumprido: health preservado, 176 migrations existentes e
  aplicação aditiva da migration 177 pelo startup oficial da imagem.

## POS com payload de unidade e Route Policy — 2026-09-06

- Commit publicado: `03cfcb56e04f94d8026141daff2aa77c8025c133`.
- Deploy local Coolify: `y111tvyumwq2dwsvyib26wn2`, status `finished`.
- Novo container da API: `ilpq1qfz496ec30yng1eg14g-053959927144`,
  imagem `ilpq1qfz496ec30yng1eg14g:03cfcb56e04f94d8026141daff2aa77c8025c133`,
  saudável.
- Rollout preservou o container anterior `0cb37395` até a drenagem e finalizou
  com `Rolling update completed.`.
- Banco em `178/178` migrations, `pending=0`.
- `/api/version`: 200.
- `/api/health`: 200.
- `/api/pos/register/current`: 401 sem sessão.
- Subconjunto POS/Route Policy voltou verde após a correção local:
  `pos-business-unit-authorization`, `pos-core`,
  `pos-database-repository` e `route-policy-inventory`.
- Próximo checkpoint: import fiscal por Business Unit, preservando o contrato
  de unidade recém-publicado no POS.

## Importação fiscal com Business Unit — 2026-09-06

- Commit funcional publicado e já em produção: `5a0034bf97799548e0ace9b59cdf906e53a05ef4`.
- Deployments Coolify oficiais concluídos: frontend `v73igu4zbp31v7pirznx560o`
  e API `0d8c3b43-459b-4cda-8a64-648a5533ed6f`, ambos `finished`.
- Containers ativos e saudáveis: frontend
  `lplf1bpjzgj7rb5ksyp6c1p3-060950443358` e API
  `ilpq1qfz496ec30yng1eg14g-061121590767`.
- `production:check` no runtime da API: `ok=true`; `validate.js` e
  `check-production-image.js` aprovados. Único warning esperado:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
- Banco em `179/179` migrations, `pending=0`.
- `GET /api/version`, `/api/health`, `/api/live` e `/api/ready` responderam
  HTTP 200 com o build `5a0034bf97799548e0ace9b59cdf906e53a05ef4`.
- `POST /api/fiscal/imports/received-nfe` sem sessão respondeu HTTP 401 com
  `AUTH_REQUIRED`, sem emissão fiscal e sem escrita empresarial.

## Purchases com Business Unit e Route Policy explícita — 2026-09-06

- Commit funcional publicado e já em produção:
  `d6760f29c34672d2422cfe5283641d407f81f79e`.
- Deployments Coolify oficiais concluídos: frontend
  `lplf1bpjzgj7rb5ksyp6c1p3-072342604523` e API
  `ilpq1qfz496ec30yng1eg14g-072412554214`, ambos `finished`.
- Containers ativos e saudáveis: frontend
  `lplf1bpjzgj7rb5ksyp6c1p3-072342604523` e API
  `ilpq1qfz496ec30yng1eg14g-072412554214`.
- `production:check` no runtime da API: `ok=true`; `validate.js` e
  `check-production-image.js` aprovados. Único warning esperado:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
- Banco em `179/179` migrations, `pending=0`.
- `GET /api/version`, `/api/health`, `/api/live` e `/api/ready` responderam
  HTTP 200 com o build `d6760f29c34672d2422cfe5283641d407f81f79e`.
- `GET /api/purchases` sem sessão respondeu HTTP 401 com `AUTH_REQUIRED`,
  sem escrita empresarial.
- O rollback imediato preservado foi a imagem anterior da API
  `ilpq1qfz496ec30yng1eg14g-070143523208` com build
  `266c39c6d680901ea4a6efc541bbb7d8ca588110`.

## Workshop inspections com Business Unit e Route Policy explícita — 2026-09-06

- Commits publicados: `cca1d448` (contrato funcional) e `2e3cb96b`
  (evidências locais).
- Deployments Coolify oficiais concluídos: frontend
  `lplf1bpjzgj7rb5ksyp6c1p3-075320688019` e API
  `ilpq1qfz496ec30yng1eg14g-075655472393`, ambos `finished`.
- Containers ativos e saudáveis na imagem completa
  `2e3cb96b1bf6a02ce05154afae32cfe6843d45a8`; a imagem anterior da API
  `d6760f29c34672d2422cfe5283641d407f81f79e` permaneceu saudável até a
  drenagem e fica como rollback imediato.
- `production:check` no runtime da API: `ok=true`; `validate.js` e
  `check-production-image.js` aprovados. Único warning esperado:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
- Banco em `179/179` migrations, `pending=0`.
- `GET /api/version`, `/api/health`, `/api/live` e `/api/ready` responderam
  HTTP 200 com o build `2e3cb96b1bf6a02ce05154afae32cfe6843d45a8`.
- `GET /api/workshop-inspections` sem sessão respondeu HTTP 401 com
  `AUTH_REQUIRED`, sem escrita empresarial.

## Tracking de campo com Route Policy explícita — 2026-09-06

- Commit publicado: `266c39c6d680901ea4a6efc541bbb7d8ca588110`.
- Deployment oficial da API enfileirado pelo helper local do Coolify com UUID
  `gqqixre716w9uqr6ntswmztn` e finalizado como `finished`.
- Novo container da API: `ilpq1qfz496ec30yng1eg14g-070143523208`, imagem
  `ilpq1qfz496ec30yng1eg14g:266c39c6d680901ea4a6efc541bbb7d8ca588110`,
  saudável.
- O frontend auto-convergiu para o mesmo SHA do branch e permaneceu saudável em
  `lplf1bpjzgj7rb5ksyp6c1p3-065521417026`, sem alteração manual de runtime.

## Tracking/field production-proven — 2026-09-06

- `tracking/field` permanece production-proven no checkpoint já publicado.
- O checklist foi fechado sem reabertura do backlog: route policy explícita,
  runtime proof e evidencia de produção seguem válidos.
- Este checkpoint não reentra na fila pendente; o próximo item efetivo passa a
  ser `marketplace lifecycle`.
