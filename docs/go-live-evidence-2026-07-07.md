# DZ23 Go-Live Evidence - 2026-07-07

> Documento histórico; o produto atual não inclui n8n nem Twilio (ver `PLANO-MESTRE.md`).

Este registro consolida a evidencia atual coletada em producao para o build
`bc2c3f46cb178be61f7039121ad4c31846e81a4d`.

Nenhum secret, token, senha, cookie ou hash foi impresso durante a coleta. As
credenciais E2E usadas nos testes autenticados foram carregadas por arquivo
temporario local ou geradas em runtime e removidas ao final.

## Commit Em Producao

- `GET https://api.dz23.com.br/api/version`: `200`
- Build reportado pela API: `bc2c3f46cb178be61f7039121ad4c31846e81a4d`
- Ambiente reportado pela API: `production`
- Container API validado via endpoints publicos e comandos operacionais no container atual do app `ilpq1qfz496ec30yng1eg14g`.

## Validações Publicas

- `npm run smoke:public`: OK, `21/21`
  - marketing root: `200`
  - app root: `200`
  - checkout routes: `200`
  - first-login route: `200`
  - service worker: `200`
  - API health/live/ready/version: `200`
  - billing plans: `200`
  - license sem autenticacao: `401` esperado
  - CORS permitido para dominios oficiais, preview Lovable especifico e localhost controlado
  - CORS rejeita origem nao permitida sem wildcard inseguro
- `npm run smoke:tls`: OK, `3/3`
  - `www.dz23.com.br`: certificado Let's Encrypt valido ate `2026-10-03`
  - `dz23.com.br`: certificado Let's Encrypt valido ate `2026-10-03`
  - `api.dz23.com.br`: certificado Let's Encrypt valido ate `2026-10-01`
- `npm run smoke:version`: OK
  - versao: `1.0.0`
  - build curto: `bc2c3f46cb17`
  - ambiente: `production`

Origins CORS validados:

- `https://dz23.com.br`
- `https://www.dz23.com.br`
- `https://app.dz23.com.br`
- `https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app`
- `http://localhost:8080`
- `http://localhost:5173`

## Readiness Publica

Endpoints publicos:

- `GET /api/health`: `200`
- `GET /api/live`: `200`
- `GET /api/ready`: `200`
- `GET /api/version`: `200`

`/api/ready` reportou conectado:

- database
- redis
- storage
- storageAudit
- aiMemory / Qdrant
- aiMemoryAudit
- Sofia forget audit/idempotency
- credentials
- authAttempts
- accountFlows
- sessions
- users
- membership
- companies
- billing com repository `drizzle` e Stripe gateway configurado

## Checks No Container De Producao

Executados dentro do container da API em producao:

- `npm run production:check`: OK
  - `db:migration:validate`: OK
  - `check:production-image`: OK
  - warning unico: `SECRET_ROTATION_ATTESTATION_MISSING`
- `npm run db:migration:status`: OK
  - `pending=0`
  - `applied=19`
  - `total=19`
- `npm run production:smoke`: OK
  - `/api/health`: `200`
  - `/api/live`: `200`
  - `/api/ready`: `200`
  - `/api/version`: `200`
  - `/api/billing/plans`: `200`
  - checkout publico: skipped por seguranca sem `SMOKE_PUBLIC_CHECKOUT=true`
  - login: skipped sem `AUTH_EMAIL`/senha no container

## E2E De Producao Autenticado

Executado via `npm run smoke:e2e:prod` com usuario E2E criado pelo comando
oficial `npm run test-user:upsert` dentro do container. A senha foi gerada em
runtime, mantida apenas no processo local e removida do ambiente ao final.
O usuario temporario foi revogado com `npm run test-user:cleanup`, incluindo
credential, membership, billing customer, subscription, workspace, company,
tenant e user.

Resultado: `4/4` testes OK.

Fluxos validados:

- tela de login sem auth autoinjetado
- login real
- `/api/auth/me`
- `/api/auth/sessions`
- rotas principais autenticadas
- logout
- dashboard real de billing/license
- checkout com redirecionamento para Stripe
- estado controlado de portal
- retry controlado no setup de modulo do E2E para falhas transientes de rede,
  sem mascarar status HTTP real da API

## Validações Locais Do Frontend

Executadas no workspace local contra o commit atual:

- `npm run typecheck`: OK
- `npm run lint`: OK
- `npm run build`: OK
- `npm run test`: OK, `28` arquivos / `78` testes
- `npm run security:secrets`: OK, nenhum secret versionado detectado
- `npm audit --omit=dev`: OK, `0` vulnerabilidades

## Validações Locais Do Backend

Executadas no workspace local contra o commit atual:

- `npm --prefix backend run typecheck`: OK
- `npm --prefix backend run build`: OK
- `npm --prefix backend run test`: OK, `94` arquivos / `814` testes
- `npm --prefix backend run db:migration:validate`: OK, `19` migrations validas

## Runtime Secret Inventory

Executado no container real com saida sanitizada:

- `rotationGateOk=false`
- Required scopes: `10`
- Configured env keys: `31`
- Missing env keys: `7`

Escopos configurados e exigindo atestado de rotacao:

- `ai-providers`
- `core`
- `email`
- `meta-whatsapp`
- `oauth`
- `observability`
- `stripe`
- `web-push`

Env keys ausentes ou opcionais/parciais observadas no inventario:

- `GOOGLE_SPEECH_API_KEY`
- `GOOGLE_TTS_API_KEY`
- `EVOLUTION_API_KEY`
- `EVOLUTION_WEBHOOK_SECRET`
- `QDRANT_API_KEY`

Ausencia dessas envs nao quebrou os smokes atuais. Elas indicam integracoes
opcionais, parciais ou fallbacks ainda nao ativados no runtime.

Observacao operacional: o inventario local fora do container nao tem acesso aos
envs de producao e, portanto, nao deve ser usado como evidencia de configuracao
runtime. A fonte autoritativa para envs ativos e o inventario executado dentro
do container da API.

## Gate Final De Go-Live

- `npm run security:rotation` no container: FALHOU FECHADO, conforme esperado
- Motivo: falta `SECRET_ROTATION_ATTESTED_AT` e `SECRET_ROTATION_ATTESTED_SCOPES`
- `npm run go-live:validate`: bloqueado corretamente enquanto nao houver
  credencial operacional segura e atestado formal de rotacao

Nao declarar go-live publico irrestrito ate que:

1. Todos os secrets expostos fora do secret manager sejam rotacionados nos provedores reais.
2. Os valores antigos sejam revogados.
3. Coolify/runtime seja atualizado sem imprimir valores.
4. `SECRET_ROTATION_ATTESTED_AT` e `SECRET_ROTATION_ATTESTED_SCOPES` sejam configurados.
5. `npm run security:rotation`, `npm run production:check` e `npm run go-live:validate` passem com atestado ativo.

## Decisao Operacional

App, API, Auth, Billing, License, Marketplace, CORS e rotas principais estao
operacionais nos smokes publicos e autenticados executados em 2026-07-07.

O sistema nao deve ser declarado `DZ23 1.0 Enterprise - go-live irrestrito`
enquanto o gate formal de rotacao de secrets estiver pendente.

## Evidencia Adicional Pos-Deploy 4beed47

Executada em `2026-07-07T20:06:43-03:00`, apos o deploy publico do commit
`4beed47a67f6`.

### Runtime Publico

- `GET https://api.dz23.com.br/api/version`: OK
  - `version=1.0.0`
  - `build=4beed47a67f6`
  - `environment=production`
- API container observado no Oracle/Coolify:
  - imagem `ilpq1qfz496ec30yng1eg14g:4beed47a67f6...`

### CORS E Login

Preflight `OPTIONS /api/auth/login` validado com `204` e
`Access-Control-Allow-Origin` especifico, sem wildcard com credentials:

- `https://dz23.com.br`: OK
- `https://www.dz23.com.br`: OK
- `https://app.dz23.com.br`: OK
- `https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app`: OK
- `http://localhost:8080`: OK
- `http://localhost:5173`: OK

Login real pela origem `https://dz23.com.br`:

- `POST /api/auth/login`: `200`
- `Access-Control-Allow-Origin=https://dz23.com.br`
- `accessToken` e `refreshToken`: presentes e omitidos da evidencia

### Frontend

`npm run frontend:validate`:

- `lint`: OK
- `typecheck`: OK
- `build`: OK
- `verify:production-bundle`: OK
- `test:coverage`: OK, `29` arquivos / `84` testes
- `npm audit --omit=dev`: primeira tentativa falhou por DNS temporario
  `ENOTFOUND registry.npmjs.org`; repetida isoladamente com sucesso e `0`
  vulnerabilidades.

Bundle publicado:

- `https://dz23.com.br/auth/login`: `200`
- HTML principal: `Cache-Control: no-store`
- CSP permite `connect-src` para `https://api.dz23.com.br`
- Runtime do bundle usa fallback production para `https://api.dz23.com.br`
- Nenhum `supabase` encontrado nos chunks JS publicados inspecionados
- Nenhum endpoint antigo `app.dz23.com.br/api/billing` encontrado nos chunks
  JS publicados inspecionados

### Smokes Publicos

- `npm run smoke:public`: OK, `21/21`
- `npm run smoke:tls`: OK, `3/3`
  - `www.dz23.com.br`: Let's Encrypt, expira em `2026-10-03`
  - `dz23.com.br`: Let's Encrypt, expira em `2026-10-03`
  - `api.dz23.com.br`: Let's Encrypt, expira em `2026-10-01`
- `npm run smoke:version`: OK, build publico `4beed47a67f6`

### Backend Local

Valido no workspace local antes do deploy:

- `npm --prefix backend run lint`: OK
- `npm --prefix backend run typecheck`: OK
- `npm --prefix backend run build`: OK
- `npm --prefix backend run test`: OK, `96` arquivos / `833` testes
- `npm --prefix backend run test:coverage`: OK, `96` arquivos / `833` testes
  - statements: `70.11%`
  - branches: `62.88%`
  - functions: `71.63%`
  - lines: `70.27%`
- `npm --prefix backend run security:secrets`: OK
- `npm --prefix backend run db:migration:validate`: OK, `19` migrations
- `npm --prefix backend audit --omit=dev`: OK, `0` vulnerabilidades

### Backend Runtime No Container

- `npm run production:check`: OK, com warning controlado
  `SECRET_ROTATION_ATTESTATION_MISSING`
- `npm run db:migration:status`: OK
  - `pending=0`
  - `applied=19`
  - `total=19`
- `npm run security:runtime-inventory`: executado, saida sanitizada
  - `rotationGateOk=false`
  - `configuredEnvKeys=31`
  - `missingEnvKeys=7`
- `npm run security:rotation`: FALHOU FECHADO, conforme esperado
  - falta `SECRET_ROTATION_ATTESTED_AT`
  - falta `SECRET_ROTATION_ATTESTED_SCOPES`
  - escopos pendentes: `ai-providers`, `core`, `email`, `meta-whatsapp`,
    `n8n`, `oauth`, `observability`, `stripe`, `twilio`, `web-push`

### Blocker Restante

Estado tecnico publico esta saudavel nos smokes executados. O bloqueio formal
para declarar go-live irrestrito permanece exclusivamente o gate de rotacao e
atestacao de secrets do runtime.

## Evidencia Adicional Pos-Deploy 3c329ea

Executada em `2026-07-07T20:29:16-03:00`, apos o deploy publico do commit
`3c329ea0b865`.

### Runtime Publico

- `GET https://api.dz23.com.br/api/version`: OK
  - `version=1.0.0`
  - `build=3c329ea0b865`
  - `environment=production`
- API container observado no Oracle/Coolify:
  - imagem `ilpq1qfz496ec30yng1eg14g:3c329ea0b865...`

### Smokes Publicos

- `npm run smoke:version`: OK, build publico `3c329ea0b865`
- `npm run smoke:public`: OK, `21/21`

### Backend Runtime No Container

- `npm run production:check`: OK, com warning controlado
  `SECRET_ROTATION_ATTESTATION_MISSING`
- `npm run db:migration:status`: OK
  - `pending=0`
  - `applied=19`
  - `total=19`
- `npm run security:runtime-inventory`: executado, saida sanitizada com novos
  contadores separados para escopos obrigatorios e opcionais:
  - `rotationGateOk=false`
  - `requiredScopes=10`
  - `configuredEnvKeys=31`
  - `missingEnvKeys=7`
  - `requiredConfiguredEnvKeys=31`
  - `requiredMissingEnvKeys=4`
  - `optionalConfiguredEnvKeys=0`
  - `optionalMissingEnvKeys=3`
  - `attestation.missingScopes`: `ai-providers`, `core`, `email`,
    `meta-whatsapp`, `n8n`, `oauth`, `observability`, `stripe`, `twilio`,
    `web-push`

### Blocker Restante

O deploy atual melhorou a leitura operacional do inventario de secrets, mas
nao atesta rotacao. O go-live irrestrito continua bloqueado ate que os secrets
ativos sejam rotacionados nos provedores, valores antigos revogados e
`SECRET_ROTATION_ATTESTED_AT`/`SECRET_ROTATION_ATTESTED_SCOPES` sejam
configurados no runtime.

## Evidencia Autenticada API + Frontend Pos-Deploy 48032ac

Executada em `2026-07-07T20:34:09-03:00` contra producao publica. Credenciais
operacionais foram fornecidas somente via env temporaria local e nao foram
registradas na evidencia.

### API Authenticated Smoke

Comando: `npm run smoke:go-live:sales` com `SMOKE_CHECKOUT=true` e
`SMOKE_EXPECT_BUILD_SHA=48032acd1b3e...`.

Resultado: OK.

Checks aprovados:

- `GET /api/health`: `200`
- `GET /api/live`: `200`
- `GET /api/ready`: `200`
- `GET /api/version`: `200`, build esperado
- `GET /api/billing/plans`: `200`
- `POST /api/auth/login`: `200`
- `GET /api/auth/me`: `200`
- `GET /api/auth/sessions`: `200`
- `GET /api/license/status`: `200`
- `GET /api/license/features`: `200`
- `GET /api/license/limits`: `200`
- `POST /api/license/check-feature`: `200`
- `POST /api/sofia/chat`: `200`
- `POST /api/billing/checkout/session`: `200`
- `POST /api/billing/portal/session`: `400` controlado, tratado como OK porque
  o cliente Stripe pode ainda nao existir
- `POST /api/auth/refresh`: `200`
- `POST /api/auth/logout`: `200`
- `GET /api/auth/me` pos-logout: `401`, esperado

### Frontend E2E Real

Comando: `npm run smoke:e2e:prod` contra:

- frontend: `https://dz23.com.br`
- API: `https://api.dz23.com.br`

Resultado: OK, `4` testes / `4` aprovados em `28.3s`.

Fluxos E2E aprovados:

- tela de login renderiza sem auth semeada
- login real, checks de sessao API, rotas principais e logout
- dashboard real de billing/licenca, checkout Stripe e estado controlado do
  portal

### Estado Final Deste Ciclo

Auth, Billing, License, Sofia, Checkout e Marketplace tiveram smoke autenticado
real aprovado em producao. Nenhum token, cookie, senha ou header sensivel foi
registrado na evidencia. O blocker remanescente continua sendo exclusivamente
o gate formal de rotacao/atestacao de secrets.
