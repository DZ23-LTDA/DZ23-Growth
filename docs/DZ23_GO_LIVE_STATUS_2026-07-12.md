# DZ23 Go-Live Status - 2026-07-12

## Escopo

Validacao sanitizada do estado atual do DZ23 para operacao final de cliente, sem imprimir senhas, tokens, hashes, cookies ou secrets.

## Fonte de Verdade

- Repositorio local oficial: `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`
- Branch: `main`
- Commit API implantado: `5ef799a61a71a67127106ba388d191c6cb1ff922`
- Versao publica da API: `1.0.0`
- Ambiente API: `production`

## Estado Atual

### API

- `GET https://api.dz23.com.br/api/health`: 200
- `GET https://api.dz23.com.br/api/live`: 200
- `GET https://api.dz23.com.br/api/ready`: 200
- `GET https://api.dz23.com.br/api/version`: 200
- `npm run production:check`: OK com warning controlado `SECRET_ROTATION_ATTESTATION_MISSING`
- `npm run db:migration:status`: OK
- Migrations: `pending=0`, `applied=21`, `total=21`

Atualizacao 2026-07-14:

- Frontend e API estao no commit `5ef799a61a71a67127106ba388d191c6cb1ff922`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run audit:routes` autenticado: OK, 43 rotas autenticadas e 19 rotas Admin Master, 0 findings.
- `npm run smoke:e2e:prod`: OK, 4 testes executados e 1 teste destrutivo de Starter signup pulado por seguranca.
- Webhook Meta assinado: OK, 200, dispatch enfileirado.
- Smoke real Meta: mensagem enviada pela Evolution para o numero Meta configurado; Evolution registrou `messages.update`, mas nenhum inbound Meta chegou ao backend na janela observada. Graph API confirmou WABA inscrito e telefone configurado, porem o status de verificacao de codigo do numero esta `EXPIRED`.
- `cerebrosofia.dz23.com.br`: OK, 200 apos restauracao do container `cerebrosofia-app` e restart policy `unless-stopped`.
- `ia.dz23.com.br`: deixou de retornar 503 e agora redireciona para `https://cerebrosofia.dz23.com.br/`; Ollama nao foi exposto publicamente.
- Backup operacional: dump PostgreSQL da DZ23 API gerado em `/home/ubuntu/dz23-backups/20260714T023555Z`, com `SHA256SUMS`.
- Restore probe: restauracao schema-only da DZ23 API validada em banco temporario; o banco temporario foi removido apos a validacao.

### Frontend

- Build local: OK
- Typecheck local: OK
- Lint local: OK
- Testes locais: OK
- Audit local: 0 vulnerabilidades
- Starter publico: fluxo automatico validado via API e UI; nao depende de contato com vendas.

### Autenticacao e Usuarios

- `adm@dz23.com.br`: usuario final de Admin Master, role efetiva `platform_owner`.
- `teste@teste.com.br`: usuario comum de teste, role efetiva `operator`, plano Enterprise ativo.
- Fluxos validados: login, `/api/auth/me`, `/api/auth/sessions`, refresh e logout.
- Tokens, cookies e senhas foram omitidos das evidencias.

### Sofia e WhatsApp

- Sofia Native Pipeline: ativo como caminho resiliente.
- Meta WhatsApp:
  - Webhook backend e assinatura: configurados.
  - App inscrito no WABA.
  - Rota `meta_whatsapp` configurada em `channel_routing`.
- Evolution:
  - Rota `evolution` configurada em `channel_routing`.
  - Timeout de envio outbound controlado por `SOFIA_CHANNEL_SEND_TIMEOUT_MS`.
  - Webhook nao fica mais preso em chamadas longas quando o provedor nao responde.

## Validacoes Locais Executadas

### Frontend

- `npm run typecheck`: OK
- `npm run lint`: OK
- `npm run build`: OK
- `npm run test`: OK, 29 arquivos, 88 testes
- `npm audit --omit=dev`: OK, 0 vulnerabilidades

### Backend

- `npm run typecheck`: OK
- `npm run lint`: OK
- `npm run build`: OK
- Testes criticos: OK, 4 arquivos, 63 testes
  - `sofia-channel-gateway.test.ts`
  - `public-sofia-channels.test.ts`
  - `meta-whatsapp-cloud-api.test.ts`
  - `billing-backend-enterprise.test.ts`
- `npm run security:secrets`: OK, reexecutado em 2026-07-13, sem secrets versionados detectados
- `npm run db:migration:validate`: OK, 21 migrations validas
- `npm audit --omit=dev`: OK, 0 vulnerabilidades

## Bloqueios Externos Restantes

### 1. Rotacao formal de secrets

`production:check` esta OK, mas ainda registra o warning:

- `SECRET_ROTATION_ATTESTATION_MISSING`

Escopos que exigem atestado real de rotacao antes de go-live publico definitivo:

- `ai-providers`
- `core`
- `email`
- `evolution`
- `meta-whatsapp`
- `oauth`
- `observability`
- `stripe` quando legado/fallback continuar configurado
- `web-push`

Nao foi criado atestado local falso. Esse controle so deve ser marcado como concluido apos rotacao real nos provedores.

### 3. Smoke WhatsApp real

Backend, webhook, roteamento e Evolution estao prontos, mas ainda falta smoke com mensagem real de cliente pelo WhatsApp pareado, monitorando inbound, resposta Sofia, outbound e logs. Meta WhatsApp tambem depende do painel Meta/Business quando houver pendencia de nome, codigo ou verificacao.

### 4. Frontend route smoke

Ainda falta reexecutar smoke de rotas frontend autenticadas/publicas contra a build final depois do commit `645b3b0`, incluindo `/checkout`, `/checkout/success`, Auth, Billing/License, Marketplace e rotas protegidas criticas.

### 5. Backup e Disaster Recovery

Ainda falta evidencia atual de backup executado, restauracao ensaiada em ambiente nao produtivo, RPO/RTO aceitos e runbook de rollback/restore aprovado para a linha final.

## Decisao

O DZ23 esta operacional no que depende de codigo, deploy, banco, frontend, backend, Billing, License, Starter, Marketplace e Sofia Native.

Para declarar go-live publico definitivo sem ressalvas, ainda faltam as acoes externas de:

1. rotacionar e atestar secrets expostos;
2. executar smoke WhatsApp real;
3. manter rotina recorrente de backup/DR e executar restauracao completa periodica em ambiente nao produtivo;
4. repetir smoke real de provedores externos antes de marketing amplo.
