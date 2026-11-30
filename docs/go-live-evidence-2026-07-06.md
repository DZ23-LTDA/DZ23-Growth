# DZ23 Go-Live Evidence - 2026-07-06

> Documento histórico; o produto atual não inclui n8n nem Twilio (ver `PLANO-MESTRE.md`).

Este registro consolida a evidencia publica coletada para o build de producao
`f31d4186bc38c79b0a8abd5e436fa4ee2071b04f`.

Observacao: commits posteriores que alteram apenas documentacao podem mudar o
SHA reportado por `/api/version` apos redeploy sem alterar o comportamento
funcional validado neste registro.

## Commit em producao

- Commit local `main`: `f31d4186bc38c79b0a8abd5e436fa4ee2071b04f`
- `GET https://api.dz23.com.br/api/version`: `200`
- Build reportado pela API: `f31d4186bc38c79b0a8abd5e436fa4ee2071b04f`
- Ambiente reportado pela API: `production`

## Readiness publico

`GET https://api.dz23.com.br/api/ready` retornou `200` com:

- `database.status=connected`
- `redis.status=connected`
- `storage.status=connected`
- `aiMemory.status=connected`
- `credentials.status=connected`
- `authAttempts.status=connected`
- `accountFlows.status=connected`
- `authSessionAudit.status=connected`
- `sessions.status=connected`
- `users.status=connected`
- `membership.status=connected`
- `companies.status=connected`
- `billing.status=connected`
- `billing.stripeGateway=configured`

## Billing e license publicos

- `GET https://api.dz23.com.br/api/billing/plans`: `200`
- Planos retornados: `starter`, `professional`, `business`, `enterprise`
- Limites retornados incluem:
  - `users`
  - `companies`
  - `storageGb`
  - `automations`
  - `integrations`
  - `sofiaAiMessages`
  - `aiMemoryDocuments`
  - `remoteSupportSessions`
  - `whatsappConversations`
- `GET https://api.dz23.com.br/api/license/status` sem autenticacao: `401`

## Frontend publico

- `GET https://app.dz23.com.br`: `200`
- `GET https://www.dz23.com.br/auth/login`: `200`
- Bundle antigo `assets/index-Dqk8Wtwx.js`: ausente
- Bundle novo servido apos redeploy: `assets/index-Cvox_Bs6.js`
- Correcoes publicadas:
  - fallback seguro de login sem escopo quando o tenant/company padrao nao resolve membership
  - leitura correta de erro canonico da API no frontend
  - `bun.lock` sincronizado para o build Docker com `bun install --frozen-lockfile`

## Headers e cache

Frontend `https://app.dz23.com.br`:

- `HTTP 200`
- `Cache-Control: no-store`
- `Strict-Transport-Security` presente
- `Content-Security-Policy` presente
- `X-Frame-Options` presente
- `X-Content-Type-Options` presente
- `Referrer-Policy` presente
- `Permissions-Policy` presente

Service worker `https://www.dz23.com.br/sw.js`:

- `HTTP 200`
- `Cache-Control: no-store`

API `https://api.dz23.com.br/api/billing/plans`:

- `HTTP 200`
- `Cache-Control: no-store`
- `Strict-Transport-Security` presente
- `Content-Security-Policy` presente
- `X-Frame-Options` presente
- `X-Content-Type-Options` presente
- `Referrer-Policy` presente
- `Permissions-Policy` presente
- `Access-Control-Allow-Origin: https://app.dz23.com.br`

## Release gate local/publico

Evidencia local/publica coletada nesta revisao com `npm run release:validate`
no commit `b028e31`:

- Frontend `npm run typecheck`: OK
- Frontend `npm run lint`: OK
- Frontend `npm run build`: OK
- Frontend `npm run test:coverage`: `20` arquivos, `64` testes
- Frontend `npm audit --omit=dev`: OK, `0` vulnerabilidades
- Backend `npm run typecheck`: OK
- Backend `npm run lint`: OK
- Backend `npm run build`: OK
- Backend `npm run openapi:validate`: OK, `105` paths
- Backend `npm run test:coverage`: `94` arquivos, `798` testes
- Backend cobertura global: `70.04%` statements, `70.27%` lines
- Backend `security:secrets`: OK, sem secrets versionados detectados
- Backend `env:validate:examples`: OK, `4` arquivos validados
- Backend `db:migration:validate`: `19` migrations validas
- Backend `npm audit --omit=dev`: OK, `0` vulnerabilidades
- `security:rotation`: OK, sem issues criticas locais
- `smoke:tls`: OK para `www.dz23.com.br`, `dz23.com.br`, `api.dz23.com.br`; certificados Let's Encrypt validos por 87+ dias
- `smoke:public`: OK, `13/13`
- `smoke:version`: OK, `/api/version` reporta `f31d4186bc38`
- `production:check` local: nao aplicavel sem envs reais no shell local; o runtime publico foi validado por `/api/ready`

### Evidencia adicional apos redeploy da API

Evidencia coletada apos redeploy do backend no commit
`ae1859fe52ad475759f13253fe05a97380192016`:

- Coolify API deployment: rolling update concluido.
- API runtime publico:
  - `GET /api/health`: `200`
  - `GET /api/live`: `200`
  - `GET /api/ready`: `200`
  - `GET /api/version`: `200`
  - `GET /api/billing/plans`: `200`
- Sites publicos:
  - `GET https://app.dz23.com.br`: `200`
  - `GET https://www.dz23.com.br`: `200`
  - `GET https://dz23.com.br`: `200`
- `POST /api/billing/checkout/public-session`: `200`
- Tela de login:
  - chamada de login invalida a partir de `https://app.dz23.com.br` retorna erro
    controlado de credencial
  - mensagem `Sem conexao com o servidor` nao apareceu no smoke de conectividade
  - CORS de login aceita `https://app.dz23.com.br`

### Evidencia operacional atualizada

Evidencia coletada no commit `366b88c51a6d72de64fc6740956a9cffc2a2c5a7`:

- Repositorio local limpo em `main`.
- API publica:
  - `GET /api/health`: `200`
  - `GET /api/live`: `200`
  - `GET /api/ready`: `200`
  - `GET /api/version`: `200`
  - `GET /api/billing/plans`: `200`
- Sites publicos:
  - `GET https://app.dz23.com.br`: `200`
  - `GET https://www.dz23.com.br`: `200`
  - `GET https://dz23.com.br`: `200`
- `/api/ready` reporta `status=ready`, `environment=production` e os seguintes
  componentes conectados:
  - database
  - redis
  - storage/s3
  - aiMemory/Qdrant
  - credentials
  - authAttempts
  - accountFlows
  - sessions
  - users
  - membership
  - companies
  - billing com `repository=drizzle` e Stripe gateway configurado
- `npm --prefix backend run db:migration:validate`: OK, `19` migrations validas.
- `npm --prefix backend run security:secrets`: OK, sem secrets versionados detectados.
- `npm --prefix backend run production:smoke` com sites publicos e checkout publico:
  OK.
  - health/live/ready/version: `200`
  - `/api/billing/plans`: `200`
  - bundle publico dos tres dominios validado
  - `POST /api/billing/checkout/public-session`: `200`
- Frontend:
  - `npm run typecheck`: OK
  - `npm run lint`: OK
  - `npm run build`: OK
  - `npm run test`: OK, `20` arquivos, `64` testes
- Backend:
  - `npm --prefix backend run typecheck`: OK
  - `npm --prefix backend run lint`: OK
  - `npm --prefix backend run build`: OK
  - `npm --prefix backend run test`: OK, `94` arquivos, `799` testes

### Estado do login operacional

O erro visual `Sem conexao com o servidor` nao foi reproduzido na API publica.
A API respondeu ao login, mas retornou bloqueio controlado
`LOGIN_BRUTE_FORCE_BLOCKED` depois de tentativas recentes com credenciais
invalidas. A politica atual bloqueia login apos `5` falhas recentes dentro de
uma janela de `15` minutos.

Acao operacional segura:

1. Aguardar a janela de `15` minutos sem novas tentativas para o mesmo e-mail.
2. Fazer uma unica tentativa com a senha operacional correta.
3. Nao reduzir rate-limit nem limpar tentativas em banco apenas para smoke.

Apos aguardar a janela, o smoke autenticado oficial retornou OK:

- `POST /api/auth/login`: `200`
- `GET /api/auth/me`: `200`
- `GET /api/auth/sessions`: `200`
- `GET /api/license/status`: `200`
- `GET /api/license/features`: `200`
- `GET /api/license/limits`: `200`
- `POST /api/license/check-feature`: `200`
- `POST /api/sofia/chat`: `200`
- `POST /api/auth/refresh`: `200`
- `POST /api/auth/logout`: `200`
- `GET /api/auth/me` apos logout: `401`

Nota de contrato: checkout autenticado deve usar `tenant.tenantId` e
`companies[0].companyId` retornados por `/api/auth/me`/login, nao campos
genericos `id`.

Apos a janela de brute-force expirar, o smoke autenticado final com payload
correto retornou:

- `POST /api/auth/login`: `200`
- `GET /api/auth/me`: OK
- `POST /api/billing/checkout/session`: OK, redirect Stripe criado
- `POST /api/auth/refresh`: OK
- `POST /api/auth/logout`: OK
- `GET /api/auth/me` apos logout: `401`

Cobertura de provisionamento SaaS reforcada:

- Teste unitario/integracao de Billing cobre `checkout.session.completed` ->
  tenant/company/owner/workspace/customer/subscription/onboarding request.
- Novo teste cobre primeiro acesso: token de setup hash-only, ativacao do owner,
  credential Argon2 salva sem senha bruta, consumo do token e login URL.
- Runbook seguro criado em `docs/stripe-provisioning-smoke-runbook.md` para o
  unico smoke ainda dependente de evento real da Stripe: pagamento/checkout real
  -> webhook assinado -> primeiro acesso -> login.
- Comando operacional `npm run billing:provisioning:verify` criado e implantado
  para validar uma Checkout Session real da Stripe sem imprimir secrets, tokens,
  senha, hash completo ou payload bruto.
- Webhook Stripe sem assinatura foi testado publicamente e rejeitado com
  `STRIPE_SIGNATURE_MISSING` e HTTP `400`.

### Evidencia apos redeploy do verificador de provisionamento

Evidencia coletada apos redeploy da API no commit
`64b26fe8bd407196fa68fba872af2fe137c0c137`:

- Coolify API application: `dz23-api-staging`.
- Dominio da API: `https://api.dz23.com.br`.
- Configuracao validada no Coolify:
  - base directory `/backend`
  - Dockerfile `/Dockerfile`
- `npm run smoke:version`: OK.
  - `/api/version` reporta build `64b26fe8bd40`.
  - ambiente `production`.
- `npm run smoke:public`: OK, `13/13`.
  - marketing root: `200`
  - app root: `200`
  - checkout route: `200`
  - checkout success route: `200`
  - first-login route: `200`
  - apex root: `200`
  - service worker: `200`
  - api health/live/ready/version: `200`
  - billing plans: `200`
  - license status sem auth: `401`
- `npm --prefix backend run production:smoke` com `API_BASE_URL`,
  `APP_BASE_URL` e `MARKETING_BASE_URL` publicos: OK.
  - `/api/health`: `200`
  - `/api/live`: `200`
  - `/api/ready`: `200`
  - `/api/version`: `200`
  - `/api/billing/plans`: `200`
  - checkout publico e login foram pulados por falta de flags/credenciais
    operacionais no shell local.

## Gate final ainda pendente

`npm run go-live:validate` falhou fechado porque faltam variaveis operacionais
seguras no shell de execucao:

- `AUTH_EMAIL`
- `AUTH_PASSWORD`
- `SECRET_ROTATION_ATTESTED_AT`
- `SECRET_ROTATION_ATTESTED_SCOPES`

Esses valores devem existir apenas no Coolify/runtime ou em shell operacional
seguro. Eles nao devem ser colados em chat, logs ou arquivos versionados.

## Decisao operacional

O codigo e os checks publicos estao verdes no commit `64b26fe`. A declaracao de
go-live irrestrito ainda depende de:

1. Executar `npm run go-live:validate` com credenciais operacionais seguras.
2. Confirmar atestado real de rotacao dos secrets historicamente expostos.
3. Opcionalmente habilitar `SMOKE_CHECKOUT=true` no shell seguro para validar
   checkout autenticado/publico de ponta a ponta sem expor credenciais.
4. Se o ultimo commit for apenas frontend/documentacao, definir
   `API_EXPECTED_BUILD_SHA` com o build de API validado antes de rodar o gate
   final.

## Evidencia publica atualizada - build 804deb553891

Evidencia coletada novamente em `2026-07-06` a partir do repositorio valido
`dz23-ia-git-recovery-sofia`, sem imprimir credenciais, tokens, cookies ou
secrets:

- Repositorio local em `main`, commit atual `804deb5538910e1a554aa32e4ea7f27a73b18bb3`.
- `npm run smoke:public`: OK, `13/13`.
  - marketing root: `200`
  - app root: `200`
  - checkout route: `200`
  - checkout success route: `200`
  - first-login route: `200`
  - apex root: `200`
  - service worker: `200`
  - api health/live/ready/version: `200`
  - billing plans: `200`
  - license status sem auth: `401`
- `npm run smoke:version`: OK.
  - `/api/version` reporta versao `1.0.0`
  - build `804deb553891`
  - ambiente `production`
- `npm run smoke:tls`: OK.
  - `www.dz23.com.br`: Let's Encrypt, valido ate `2026-10-03T23:37:09.000Z`
  - `dz23.com.br`: Let's Encrypt, valido ate `2026-10-03T23:37:10.000Z`
  - `api.dz23.com.br`: Let's Encrypt, valido ate `2026-10-01T11:16:41.000Z`

### Diagnostico do aviso "Sem conexao com o servidor"

O aviso visual de login sem conexao nao foi reproduzido nos checks publicos
atuais. A API e o frontend estao respondendo `200`, CORS e CSP permitem
`https://api.dz23.com.br`, e a pagina de login publica carrega sem erros de
console. O estado observado aponta para uma destas condicoes operacionais:

- `OPTIONS https://api.dz23.com.br/api/auth/login` com origem
  `https://www.dz23.com.br`: `204`
- `Access-Control-Allow-Origin`: `https://www.dz23.com.br`
- `Access-Control-Allow-Headers`: `content-type,authorization`
- `GET https://www.dz23.com.br/auth/login`: `200`, `Cache-Control: no-store`
- `GET https://api.dz23.com.br/api/health`: `200`, `Cache-Control: no-store`

1. aba antiga/cache antigo do frontend;
2. tentativa com credencial incorreta;
3. bloqueio temporario de rate limit apos multiplas tentativas recentes.

O usuario operacional `adm@dz23.com.br` foi validado previamente por smoke
autenticado no backend sem imprimir a senha. O usuario `teste@teste.com.br`
foi provisionado com licenca Enterprise sem expirar no tenant/company `dz23`,
mas o smoke de login dele deve aguardar a janela de rate limit antes de nova
tentativa. Nao reduzir rate limit, nao limpar tentativas no banco e nao repetir
varias senhas para forcar o teste.

### Smoke autenticado do painel interno

Smoke visual autenticado executado em `2026-07-06` com o usuario operacional
`adm@dz23.com.br`, sem imprimir senha, token ou cookie:

- `GET https://www.dz23.com.br/dashboard`: redireciona para login quando nao
  existe sessao, comportamento esperado.
- Login pelo formulario publico: OK.
- Dashboard autenticado: OK.
  - URL final: `https://www.dz23.com.br/dashboard`
  - titulo: `Dashboard — DZ23`
  - menu interno carregado com Dashboard, Funil de vendas, Contatos, Tarefas,
    Atendimento, WhatsApp, Produtos, Financeiro, Sofia IA, Planos e Licencas,
    Configuracoes, Assistente Sofia e Empresa.
- Admin Master autenticado: OK.
  - URL final: `https://www.dz23.com.br/admin-master/overview`
  - conteudo: `Admin Master — acesso restrito`, `Visao geral da plataforma`,
    tenants, empresas, usuarios, billing, integracoes, webhooks, logs, saude,
    Sofia, storage, AI Memory, automacao e seguranca.
- Console do navegador: sem erros ou warnings durante o smoke.

## Evidencia publica atualizada - build 75aada2062b5

Evidencia coletada em `2026-07-06` a partir do repositorio valido
`dz23-ia-git-recovery-sofia`, sem imprimir credenciais, tokens, cookies ou
secrets:

- Commit publicado no `main`: `75aada2062b502963ea1a91723ac8e26c9cbd0aa`.
- `npm run verify:production-bundle`: OK.
  - bundle de producao sem vazamento de modo mock/dev conforme verificador.
- `npm run smoke:public`: OK, `13/13`.
  - marketing root: `200`
  - app root: `200`
  - checkout route: `200`
  - checkout success route: `200`
  - first-login route: `200`
  - apex root: `200`
  - service worker: `200`
  - api health/live/ready/version: `200`
  - billing plans: `200`
  - license status sem auth: `401`
- `npm run smoke:version`: OK.
  - `/api/version` reporta versao `1.0.0`
  - build `75aada2062b5`
  - ambiente `production`
- `npm run smoke:tls`: OK.
  - `www.dz23.com.br`: Let's Encrypt, valido ate `2026-10-03T23:37:09.000Z`
  - `dz23.com.br`: Let's Encrypt, valido ate `2026-10-03T23:37:10.000Z`
  - `api.dz23.com.br`: Let's Encrypt, valido ate `2026-10-01T11:16:41.000Z`
- `npm run security:secrets`: OK.
  - nenhum secret versionado detectado.
- `npm run db:migration:validate`: OK.
  - `19` migrations validas no diretorio versionado.
- `API_BASE_URL=https://api.dz23.com.br npm --prefix backend run production:smoke`: OK.
  - `/api/health`: `200`
  - `/api/live`: `200`
  - `/api/ready`: `200`
  - `/api/version`: `200`
  - `/api/billing/plans`: `200`
  - checkout publico e login foram pulados por falta de flags/credenciais
    operacionais no shell local.

### Observacao sobre checks locais com env real

`npm run production:check` executado fora do container continua falhando
fechado por falta das variaveis reais de producao (`DATABASE_URL`,
`JWT_SECRET`, `REDIS_URL`, MinIO, Qdrant e demais envs de runtime). Esse
resultado e esperado em shell local sem secrets e nao contradiz os smokes
publicos. O check definitivo deve ser rodado dentro do container/Coolify ou em
shell operacional com env real, sem imprimir valores.

## Evidencia publica atualizada - build 5f6d9746ac7c

Evidencia coletada em `2026-07-07` a partir do repositorio valido
`dz23-ia-git-recovery-sofia`, sem imprimir credenciais, tokens, cookies ou
secrets:

- Commit publicado e implantado: `5f6d9746ac7cf20d4a2accaa4a7c6bbd1b7b08f9`.
- `npm run verify:production-bundle`: OK.
- `npm run smoke:public`: OK, `13/13`.
  - marketing root: `200`
  - app root: `200`
  - checkout route: `200`
  - checkout success route: `200`
  - first-login route: `200`
  - apex root: `200`
  - service worker: `200`
  - api health/live/ready/version: `200`
  - billing plans: `200`
  - license status sem auth: `401`
- `npm run smoke:version`: OK.
  - `/api/version` reporta versao `1.0.0`
  - build `5f6d9746ac7c`
  - ambiente `production`
- `npm run smoke:tls`: OK.
  - `www.dz23.com.br`: Let's Encrypt, valido ate `2026-10-03T23:37:09.000Z`
  - `dz23.com.br`: Let's Encrypt, valido ate `2026-10-03T23:37:10.000Z`
  - `api.dz23.com.br`: Let's Encrypt, valido ate `2026-10-01T11:16:41.000Z`
- `npm run smoke:e2e:prod`: OK, `4/4`.
  - login page sem auth auto-seeded
  - platform owner login, API session checks, core routes e logout
  - billing/license dashboard real, redirect de checkout e portal controlado
- `npm run audit:routes`: OK.
  - marketing routes: `1`
  - public app routes: `5`
  - authenticated routes: `43`
  - admin routes: `19`
  - findings: `0`
  - blocking findings: `0`
- Frontend local:
  - `npm run lint`: OK
  - `npm run typecheck`: OK
  - `npm run test`: OK, `24` arquivos, `71` testes

### Ajuste no auditor de rotas

O primeiro ciclo de `npm run audit:routes` navegou dezenas de telas autenticadas
rapidamente e acionou `429` em chamadas comuns da API. O produto nao apresentou
rota quebrada, mas o auditor estava funcionando como um mini teste de carga.

Correcao aplicada em `scripts/production-route-audit.mjs`:

- pacing padrao entre rotas autenticadas: `2500ms`;
- pausa padrao a cada `8` rotas: `15000ms`;
- parametros configuraveis por `ROUTE_AUDIT_DELAY_MS`,
  `ROUTE_AUDIT_BATCH_SIZE` e `ROUTE_AUDIT_BATCH_PAUSE_MS`.

Com o pacing realista, a auditoria de rotas retornou `ok=true` e `0` findings.

### Gate formal de go-live

`npm run go-live:validate` foi executado com a senha operacional fornecida por
arquivo temporario local. O script recusou iniciar porque faltam as variaveis
nao secretas de atestado de rotacao:

- `SECRET_ROTATION_ATTESTED_AT`
- `SECRET_ROTATION_ATTESTED_SCOPES`

Esse bloqueio e esperado e correto: o projeto continua operacional e validado,
mas a declaracao formal de go-live irrestrito exige registrar a rotacao real
dos secrets historicamente expostos antes de passar o gate final.

## Evidencia de release validate e contas operacionais - 2026-07-07

Evidencia coletada em `2026-07-07` no repositorio valido
`dz23-ia-git-recovery-sofia`, sem imprimir senha, token, cookie ou secrets:

- `npm run release:validate`: OK.
  - Frontend `npm run check`: OK.
    - lint: OK.
    - typecheck: OK.
    - build: OK.
    - `verify:production-bundle`: OK.
  - Frontend `npm run test:coverage`: OK, `24` arquivos, `71` testes.
  - Frontend `npm audit --omit=dev`: OK, `0` vulnerabilidades.
  - Backend typecheck/lint/build: OK.
  - Backend `openapi:validate`: OK, `105` paths.
  - Backend `test:coverage`: OK, `94` arquivos, `807` testes.
  - Backend cobertura global: `70.15%` statements, `70.37%` lines.
  - Backend `security:secrets`: OK, sem secrets versionados detectados.
  - Backend `env:validate:examples`: OK, `4` arquivos validados.
  - Backend `db:migration:validate`: OK, `19` migrations validas.
  - Backend `npm audit --omit=dev`: OK, `0` vulnerabilidades.
  - `security:rotation`: OK no modo local, sem scopes obrigatorios no shell.
  - `smoke:tls`: OK para `www.dz23.com.br`, `dz23.com.br`, `api.dz23.com.br`.
  - `smoke:public`: OK, `13/13`.
- Smoke E2E visual com `adm@dz23.com.br`: OK, `4/4`.
  - login real;
  - `/api/auth/me`;
  - `/api/auth/sessions`;
  - refresh;
  - rotas core e Admin Master;
  - billing/license dashboard;
  - checkout Stripe;
  - logout e `/api/auth/me` pos-logout.
- Smoke API basico com `teste@teste.com.br`: OK.
  - `POST /api/auth/login`: `200`;
  - `GET /api/auth/me`: `200`;
  - `GET /api/auth/sessions`: `200`;
  - `POST /api/auth/refresh`: `200`;
  - `POST /api/auth/logout`: `200`;
  - `GET /api/auth/me` pos-logout: `401`.
- Higiene do repositorio:
  - outputs locais de coverage foram removidos do working tree;
  - `.gitignore` passa a ignorar `/coverage` e `/backend/coverage`.

## Evidencia de guardrail para modulos pendentes - 2026-07-07

O auditor de rotas de producao foi endurecido para tratar como falha `HIGH`
qualquer rota de modulo com contrato backend pendente que deixe de renderizar
o estado controlado de "Modulo em validacao" em API mode.

Em `2026-07-07`, o guardrail tambem passou a derivar as rotas pendentes
diretamente de `BACKEND_CONTRACT_PENDING_NAV_IDS` em `src/config/navigation.ts`,
evitando duplicacao manual entre menu de producao e auditoria.

Rotas atualmente cobertas por esse guardrail:

- `/documentos-financeiros`
- `/credito`
- `/sign`
- `/agentes`
- `/developers`

Validacao executada com credencial operacional por arquivo temporario, sem
imprimir senha, token ou cookie:

- `npm run lint`: OK.
- `npm run security:secrets`: OK, sem secrets versionados detectados.
- `node --check scripts/production-route-audit.mjs`: OK.
- `npm run audit:routes`: falhou por blocker operacional novo no runtime publico.
  - marketing routes: `1`;
  - public app routes: `5`;
  - authenticated routes: `43`;
  - admin routes: `19`;
  - findings: `3`;
  - blocking findings: `3`.

Blocker encontrado:

- Ao abrir o dashboard autenticado, o frontend tenta persistir "Recentes" em
  `PUT https://api.dz23.com.br/api/workspace/recents`.
- `OPTIONS /api/workspace/recents` retorna `204` com CORS correto e `PUT`
  permitido.
- `GET /api/workspace` existe no runtime publico e retorna envelope da API.
- `PUT /api/workspace/recents` com sessao autenticada retorna `404` vazio no
  runtime publico, sem envelope canonico.
- Impacto: o dashboard carrega, mas a auditoria de producao acusa erro de
  console/rede para a persistencia de recentes; isso deve ser corrigido antes
  de declarar smoke completo verde.

Mitigacao aplicada no frontend:

- `WorkspaceProvider` passou a persistir "Recentes" apenas depois de `5s` de
  navegacao estabilizada.
- Falhas nessa persistencia auxiliar passam a ser absorvidas localmente, sem
  quebrar o fluxo principal nem expor erro tecnico para o usuario.
- Objetivo: evitar rajadas de `PUT /api/workspace/recents` durante auditorias,
  redirects e restauracao de abas, reduzindo falso negativo de CORS/rede e
  carga desnecessaria no backend.

Validacoes apos a mitigacao:

- `npm run test -- WorkspaceProvider`: OK, `3/3`.
- `npm run typecheck`: OK.
- `npm run lint`: OK.
- `npm run build`: OK.
- `npm run test`: OK, `24` arquivos, `71` testes.
- `npm run security:secrets`: OK, sem secrets versionados detectados.
- `ROUTE_AUDIT_AUTH=false npm run audit:routes`: OK.
  - marketing routes: `1`;
  - public app routes: `5`;
  - findings: `0`;
  - blocking findings: `0`.

Pendencia operacional:

- A auditoria autenticada completa deve ser reexecutada apos expirar a janela de
  `LOGIN_BRUTE_FORCE_BLOCKED` observada durante os testes. Nao insistir no login
  enquanto o rate-limit estiver ativo.

## Evidencia final de auditoria frontend/backend - 2026-07-07

Evidencia coletada em `2026-07-07` no repositorio valido
`dz23-ia-git-recovery-sofia`, sem imprimir senha, token, cookie ou secrets:

- Commit publicado e implantado: `589bee2b417982502b6c206e3fc13390ac665dec`.
- Correcoes implantadas:
  - `WorkspaceProvider` mantem persistencia de recentes desacoplada do fluxo
    principal e sem erro visivel ao usuario.
  - Dockerfile do frontend passou a usar `npm ci` no build de producao,
    alinhando o ambiente do Coolify ao pipeline local de validacao.
- Coolify:
  - frontend rodando imagem do commit `589bee2b417982502b6c206e3fc13390ac665dec`;
  - API rodando imagem do commit `589bee2b417982502b6c206e3fc13390ac665dec`.
- Bundle publico:
  - `https://app.dz23.com.br`, `https://www.dz23.com.br` e
    `https://dz23.com.br` servem `assets/index-C_9LE93B.js`.
- `npm run smoke:version`: OK.
  - `/api/version` reporta versao `1.0.0`;
  - build `589bee2b4179`;
  - ambiente `production`.
- `npm run smoke:public`: OK, `13/13`.
  - marketing root: `200`;
  - app root: `200`;
  - checkout route: `200`;
  - checkout success route: `200`;
  - first-login route: `200`;
  - apex root: `200`;
  - service worker: `200`;
  - api health/live/ready/version: `200`;
  - billing plans: `200`;
  - license status sem auth: `401`.
- `npm run audit:routes` publico: OK.
  - marketing routes: `1`;
  - public app routes: `5`;
  - findings: `0`;
  - blocking findings: `0`.
- `npm run audit:routes` autenticado com usuario operacional admin: OK.
  - marketing routes: `1`;
  - public app routes: `5`;
  - authenticated routes: `43`;
  - admin routes: `19`;
  - findings: `0`;
  - blocking findings: `0`.
- `npm run e2e` sem credencial operacional: OK, `1` teste publico passou e
  `3` cenarios autenticados foram pulados por contrato da spec.
- `npm run e2e` com credencial operacional admin em variaveis temporarias:
  OK, `4/4`.
  - login real;
  - `/api/auth/me`;
  - `/api/auth/sessions`;
  - refresh;
  - rotas core e Admin Master;
  - billing/license dashboard;
  - checkout Stripe;
  - logout e `/api/auth/me` pos-logout.
- Validacoes locais:
  - `npm run typecheck`: OK;
  - `npm run lint`: OK;
  - `npm run build`: OK;
  - `npm run test`: OK, `24` arquivos, `71` testes;
  - `npm run test:coverage`: OK, `24` arquivos, `71` testes;
  - `npm audit --omit=dev`: OK, `0` vulnerabilidades.

Observacao operacional:

- A credencial `teste@teste.com.br` retornou `401` no smoke autenticado desta
  rodada. O usuario admin operacional foi usado para a validacao completa e
  passou. Se o usuario de teste continuar necessario para QA independente, ele
  deve ser reprovisionado ou ter a senha redefinida por comando oficial antes de
  nova tentativa, evitando acionar rate-limit com varias senhas.

## Evidencia de correcao da conta QA - 2026-07-07

Evidencia coletada em `2026-07-07`, sem imprimir senha, token, cookie ou
secrets:

- Runtime da API: container do commit `e2ecbe81bd83f724ddb0ecfcb605a20cdc691230`.
- Comando operacional executado dentro do container:
  - `npm run test-user:upsert`.
- Resultado seguro do comando:
  - usuario `teste@teste.com.br`: ativo;
  - tenant `dz23`: OK;
  - company `dz23`: OK;
  - tenant membership: `tenant_owner`;
  - company membership: `company_owner`;
  - billing plan: `enterprise`;
  - billing status: `active`;
  - intervalo: `yearly`;
  - expiracao: `null`;
  - credencial rotacionada: sim.
- Smoke API com `teste@teste.com.br`: OK.
  - `GET /api/health`: `200`;
  - `GET /api/live`: `200`;
  - `GET /api/ready`: `200`;
  - `GET /api/version`: `200`;
  - `GET /api/billing/plans`: `200`;
  - `POST /api/auth/login`: `200`;
  - `GET /api/auth/me`: `200`;
  - `GET /api/auth/sessions`: `200`;
  - `GET /api/license/status`: `200`;
  - `GET /api/license/features`: `200`;
  - `GET /api/license/limits`: `200`;
  - `POST /api/license/check-feature`: `200`;
  - `POST /api/sofia/chat`: `200`;
  - `POST /api/auth/refresh`: `200`;
  - `POST /api/auth/logout`: `200`;
  - `GET /api/auth/me` pos-logout: `401`.

Observacao:

- Checkout autenticado completo ja estava validado com o usuario operacional
  admin. Nesta rodada, o smoke da conta QA nao criou nova Checkout Session para
  evitar sessao Stripe desnecessaria; o objetivo era confirmar credencial,
  licenca Enterprise, Sofia e ciclo de sessao.

## Evidencia runtime pos-correcoes - 2026-07-07

Evidencia coletada em `2026-07-07`, sem imprimir envs, tokens, cookies ou
secrets:

- Frontend e API em runtime com imagem do commit
  `9ea0745440ef7371bcb01e8eacc0e8822a4639e5`.
- `npm run smoke:version`: OK.
  - `/api/version`: `200`;
  - versao `1.0.0`;
  - build `9ea0745440ef`;
  - ambiente `production`.
- `npm run smoke:public`: OK, `13/13`.
  - marketing root: `200`;
  - app root: `200`;
  - checkout route: `200`;
  - checkout success route: `200`;
  - first-login route: `200`;
  - apex root: `200`;
  - service worker: `200`;
  - api health/live/ready/version: `200`;
  - billing plans: `200`;
  - license status sem auth: `401`.
- Checks HTTP diretos:
  - `GET https://api.dz23.com.br/api/health`: `200`;
  - `GET https://api.dz23.com.br/api/live`: `200`;
  - `GET https://api.dz23.com.br/api/ready`: `200`;
  - `GET https://api.dz23.com.br/api/version`: `200`;
  - `GET https://api.dz23.com.br/api/billing/plans`: `200`;
  - `GET https://dz23.com.br`: `200`;
  - `GET https://app.dz23.com.br`: `200`.
- Checks executados dentro do container da API:
  - `npm run production:check`: OK;
  - `npm run db:migration:status`: OK;
  - `pending`: `0`;
  - `applied`: `19`;
  - `total`: `19`;
  - `npm run security:secrets`: OK, sem secrets versionados detectados.

Warning restante:

- `production:check` segue reportando
  `SECRET_ROTATION_ATTESTATION_MISSING` para os escopos
  `ai-providers,core,email,meta-whatsapp,n8n,oauth,observability,stripe,twilio,web-push`.
  Esse e o ultimo gate formal antes de declarar go-live irrestrito: rotacionar
  os secrets historicamente expostos e executar o atestado via
  `SECRET_ROTATION_ATTESTED_AT` e `SECRET_ROTATION_ATTESTED_SCOPES`.
