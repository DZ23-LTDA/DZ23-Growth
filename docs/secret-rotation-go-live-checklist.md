# DZ23 Go-Live Secret Rotation Checklist

Este checklist registra os escopos de secrets detectados no runtime da API em
producao e o que precisa ser rotacionado antes de declarar go-live definitivo.

Nunca registre valores reais neste arquivo. Use apenas nomes logicos de envs,
status e evidencias sanitizadas.

## Playbook Operacional Atual

Use esta secao como a fonte operacional para o bloqueador de rotacao. Ela nao
rotaciona secrets, nao atesta escopos e nao substitui a evidencia privada do
operador.

### 1. Descobrir escopos ativos no runtime

Execute dentro do container da API em producao, nunca em um shell local sem as
envs reais:

```bash
API_CONTAINER="$(ssh dz23-prod "sudo -n docker ps --filter name=ilpq1qfz496ec30yng1eg14g --format '{{.Names}}' | head -n 1")"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run security:runtime-inventory"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run security:rotation-plan"
```

O inventario e o plano imprimem somente nomes de env, presenca, escopos,
pendencias e instrucoes. Eles nao imprimem valores reais e nao fecham o gate.

### 2. Rotacionar por escopo

Para cada escopo listado como `pending-attestation` no
`security:rotation-plan`:

1. Rotacione o valor no sistema dono do secret.
2. Atualize somente o secret store do Coolify/runtime.
3. Reinicie ou redeploye apenas os servicos consumidores daquele escopo.
4. Rode o comando de prova listado abaixo.
5. Revogue o valor antigo no sistema dono.
6. Registre a evidencia completa em local privado de operador.
7. Somente depois defina `SECRET_ROTATION_ATTESTED_AT` e
   `SECRET_ROTATION_ATTESTED_SCOPES` no runtime da API.

Nunca defina atestacao antes da revogacao do valor antigo. Nunca use
`SECRET_ROTATION_ATTESTED_SCOPES=all` se algum escopo ativo nao foi rotacionado
e revogado.

### 3. Matriz provider-by-provider

| Escopo | Onde rotacionar | Servico a reiniciar/redeploy | Prova depois da rotacao |
| --- | --- | --- | --- |
| `core` | Coolify API env, banco Postgres, Redis, MinIO e token interno de servico | API e qualquer worker/servico interno que consome token interno | `npm run production:check`; `npm run db:migration:status`; login, refresh, logout e `/api/ready` |
| `stripe` | Stripe Dashboard: API key e webhook endpoint; Coolify API env | API | somente se Stripe estiver ativo: billing plans, checkout controlado, webhook assinado aceito e assinatura invalida rejeitada |
| `meta-whatsapp` | Meta Developers, WhatsApp Manager e token do system user; Coolify API env | API | handshake Meta; evento real assinado; assinatura invalida rejeitada; `npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <canal-privado> --message-id <id-privado> --since-minutes 120` |
| `evolution` | Evolution API admin, instancia e webhook; Coolify API env | API e Evolution se o valor antigo for revogado | instancia `open`; webhook real recebido; `npm run sofia:whatsapp:smoke -- --provider evolution --channel-key <canal-privado> --message-id <id-privado> --since-minutes 120` |
| `ai-providers` | Painel DeepSeek e conta Ollama Cloud (providers da Sofia, D22) | API | `npm run production:check`; smoke Sofia texto (a v1 nao tem voz, visao nem leitura de documentos) |
| `oauth` | Google Cloud Console | API | callback OAuth controlado ou validacao de configuracao sem imprimir segredo; login normal continua OK |
| `email` | Resend e/ou provedor SMTP ativo | API | envio transacional controlado; e-mail de primeiro acesso ou reset request generico; dominio/sender verificado |
| `qdrant` | Qdrant dashboard quando auth estiver habilitado | API | `/api/ready` com `aiMemory` conectado; smoke Sofia memory/RAG quando aplicavel |
| `observability` | Grafana, Sentry, PostHog ou ferramenta ativa equivalente | API e frontend se a variavel for consumida no frontend | evento/log/monitor chega ao destino; `npm run verify:production-bundle`; nenhum segredo no bundle |
| `web-push` | geracao VAPID e Coolify runtime | API e frontend quando push estiver habilitado | push subscription smoke ou modulo push explicitamente desabilitado |

### 4. Gate final de rotacao

Execute somente depois que todos os escopos ativos foram rotacionados no
provedor, atualizados no Coolify/runtime e tiveram os valores antigos revogados:

```bash
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run security:rotation"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run production:check"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run go-live:validate"
```

O gate deve continuar falhando se `SECRET_ROTATION_ATTESTED_AT` ou
`SECRET_ROTATION_ATTESTED_SCOPES` estiverem ausentes para qualquer escopo
ativo. Isso e intencional.

## Evidencia Atual

- Data da auditoria: 2026-07-09.
- Ambiente: API production/staging controlada em `https://api.dz23.com.br`.
- Container auditado: app `dz23-api-staging` no Coolify. A evidencia publica
  mais recente registrada em `DZ23_VALIDATION_2026-07-09.md` confirmou runtime
  funcional em producao via smokes publicos, audit de rotas, production check,
  migration status e inventario sanitizado.
- Comando de inventario seguro disponivel no container:
  `npm run security:runtime-inventory`.
- Comando de plano operacional sanitizado disponivel no container:
  `npm run security:rotation-plan`.
- Comando de gate executado no container: `npm run security:rotation`.
- Resultado: `ok=false`.
- Motivo: faltam `SECRET_ROTATION_ATTESTED_AT` e
  `SECRET_ROTATION_ATTESTED_SCOPES`.
- Comando de readiness executado no container: `npm run production:check`.
- Resultado do readiness: OK, com warning controlado
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Comando de banco executado no container: `npm run db:migration:status`.
- Resultado de banco: `pending=0`, `applied=19`, `total=19`.
- Resultado do inventario runtime:
  - `requiredConfiguredEnvKeys=32`
  - `requiredMissingEnvKeys=0`
  - `optionalConfiguredEnvKeys=0`
  - `optionalMissingEnvKeys=3`
- Escopos exigidos pelo runtime atual:
  - `ai-providers`
  - `core`
  - `email`
  - `meta-whatsapp`
  - `oauth`
  - `observability`
  - `stripe`
  - `web-push`

Nota 2026-07-15: o contexto atual de producao informado para o ciclo de
seguranca e o commit `0d87b11cd4898f7d8352ec19f68949c254188110`. Reexecute
`security:runtime-inventory`, `security:rotation-plan` e `security:rotation`
dentro do container/API runtime atual antes de usar a lista de 2026-07-09 como
lista final. Rodar esses comandos em um shell local sem envs de producao pode
retornar zero escopos exigidos; isso nao atesta a producao.

## Escopos Conhecidos Pelo Gate Atual

| Escopo | Envs detectadas como presentes | Onde rotacionar | Servicos a reiniciar/redeploy | Validacao apos rotacao | Status |
| --- | --- | --- | --- | --- | --- |
| `core` | `JWT_SECRET`, `DATABASE_URL`, `REDIS_URL`, `MINIO_SECRET_KEY`, `INTERNAL_SERVICE_TOKEN` | Coolify, Postgres dedicado, Redis dedicado, MinIO, config interna da API | API, servicos internos que usam token interno | `production:check`, `db:migration:status`, login, `/api/ready` | pending |
| `stripe` | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Dashboard Stripe, webhook endpoint Stripe, Coolify API env | API | Checkout cria sessao, webhook assinado aceita, webhook sem assinatura rejeita | pending |
| `meta-whatsapp` | `META_APP_SECRET`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN` | Meta Developers/WhatsApp Manager, Coolify API env | API | Handshake webhook, POST assinado valido, assinatura invalida rejeitada | pending |
| `evolution` | `EVOLUTION_API_KEY`, `EVOLUTION_WEBHOOK_SECRET` | Evolution API admin, instancia e webhook, Coolify API env | API e Evolution quando aplicavel | instancia aberta, webhook real recebido, smoke WhatsApp Evolution | pending quando alguma env Evolution estiver ativa |
| `ai-providers` | `DEEPSEEK_API_KEY`, `OLLAMA_API_KEY` | Painel DeepSeek, conta Ollama Cloud e Coolify API env | API | `production:check`, smoke Sofia texto | pending |
| `oauth` | `GOOGLE_CLIENT_SECRET` | Google Cloud Console, Coolify API env | API | OAuth callback controlado ou validação de config sem expor segredo | pending |
| `email` | `RESEND_API_KEY`, `SMTP_PASSWORD` | Resend, Coolify API env | API | envio de e-mail transacional controlado, first-access email | pending |
| `qdrant` | `QDRANT_API_KEY` | Qdrant dashboard quando auth estiver habilitado, Coolify API env | API | `/api/ready` aiMemory conectado, smoke Sofia memory/RAG | pending quando Qdrant auth estiver ativo |
| `observability` | `GRAFANA_API_TOKEN`, `SENTRY_DSN`, `POSTHOG_KEY` | Grafana Cloud, Sentry, PostHog, Coolify envs de API/frontend | API e frontend conforme env | eventos/logs chegam aos destinos; nenhum secret no bundle | pending |
| `web-push` | `VAPID_PRIVATE_KEY` | geracao VAPID, Coolify API/frontend env conforme uso | API/frontend conforme implementacao | push test controlado ou modulo desabilitado se nao usado | pending |

## Quando Um Escopo Se Torna Obrigatorio

| Escopo | Regra pratica |
| --- | --- |
| `stripe` | Obrigatorio quando alguma env Stripe esta presente; Stripe e o unico provedor de cobranca (D10). |
| `evolution` | Obrigatorio quando Evolution API key, webhook secret ou instancia default esta presente. |
| `qdrant` | Obrigatorio quando `QDRANT_API_KEY` esta presente ou Qdrant auth e habilitado. |
| `ai-providers` | DeepSeek e Ollama Cloud sao independentes; rotacione apenas as chaves presentes. |
| `email` | Resend e SMTP sao independentes; rotacione apenas o provider ativo/presente. |
| `observability` | Grafana, Sentry e PostHog sao independentes; rotacione apenas destinos presentes. |

## Envs Opcionais/Fallback Ausentes No Inventario Atual

O inventario antigo listava chaves opcionais de voz como ausentes. Elas nao se
aplicam mais: a Sofia da v1 so responde texto (D22) e o codigo atual nao le
essas variaveis. O bloqueio formal de go-live permanece o atestado de rotacao
dos escopos ativos.

## Procedimento Seguro de Rotacao

Para cada escopo ativo:

1. Criar ou rotacionar o secret diretamente no provedor.
2. Atualizar somente o secret store do Coolify/runtime.
3. Redeployar apenas o servico que consome o secret.
4. Validar o smoke especifico do escopo.
5. Revogar o valor antigo no provedor.
6. Registrar a evidencia em checklist privado fora do Git.
7. Somente depois atualizar `SECRET_ROTATION_ATTESTED_AT` e
   `SECRET_ROTATION_ATTESTED_SCOPES`.

Nunca atestar um escopo antes de revogar o secret antigo. Nunca registrar neste
arquivo o valor real de token, senha, cookie, hash, chave privada ou connection
string.

## Como Atestar Sem Expor Secrets

Depois que cada secret antigo for rotacionado no provedor e atualizado no
Coolify, defina no runtime da API as envs de atestacao abaixo:

- `SECRET_ROTATION_ATTESTED_AT`: timestamp ISO da conclusao.
- `SECRET_ROTATION_ATTESTED_SCOPES`: lista separada por virgula com os escopos
  rotacionados, por exemplo `ai-providers`, `core`, `email`,
  `meta-whatsapp`, `oauth`, `observability`, `stripe` e `web-push`.

Use `SECRET_ROTATION_ATTESTED_SCOPES=all` somente se todos os escopos ativos
tiverem sido rotacionados e os valores antigos revogados no provedor.

## Inventario Runtime Sem Valores

Para conferir quais escopos e envs o container enxerga sem imprimir nenhum
valor real, execute dentro do container da API:

```bash
npm run security:runtime-inventory
npm run security:rotation-plan
```

Os comandos retornam somente nomes de env, booleans de presenca, contagens,
escopos exigidos, pendencias de atestacao e instrucoes de rotacao por escopo.
Eles nao substituem `security:rotation`; servem para auditoria operacional
segura antes do gate.

As contagens `configuredEnvKeys` e `missingEnvKeys` cobrem todos os escopos
conhecidos pelo inventario, inclusive integracoes opcionais. Para decisao de
go-live, use principalmente:

- `requiredConfiguredEnvKeys`
- `requiredMissingEnvKeys`
- `attestation.missingScopes`

As contagens `optionalConfiguredEnvKeys` e `optionalMissingEnvKeys` servem para
planejar integracoes futuras; elas nao tornam um escopo obrigatorio enquanto
nenhuma env daquele escopo estiver presente no runtime.

Integracoes independentes e alternativas devem ser classificadas por env
configurada, sem reduzir seguranca:

- Resend configurado nao torna SMTP ausente um blocker.
- Sentry configurado nao torna Grafana/PostHog ausentes blockers.

Se qualquer uma dessas envs for configurada depois, ela entra imediatamente no
escopo de rotacao e precisa de atestado real antes do go-live irrestrito.

## Gate Final

Executar:

```bash
npm run go-live:validate
```

O gate imprime apenas configuracao sanitizada. Quando
`GO_LIVE_REQUIRED_ROTATION_SCOPES` nao for definido, ele tenta derivar os
escopos exigidos a partir de `security:rotation`. Se o comando estiver sendo
executado fora do runtime da API e os envs reais nao estiverem disponiveis, o
gate informa que os escopos runtime estao indisponiveis e continua falhando
fechado ate receber `SECRET_ROTATION_ATTESTED_AT`,
`SECRET_ROTATION_ATTESTED_SCOPES` e credencial operacional segura.

O gate so deve passar quando:

- `production:check` estiver OK.
- `db:migration:status` mostrar `pending=0`.
- smokes publicos e autenticados estiverem OK.
- `security:rotation` estiver OK.
- o smoke real de provisionamento do provedor de checkout ativo tiver sido
  concluido conforme `docs/stripe-provisioning-smoke-runbook.md`.

Estado atual: ainda nao liberado para go-live publico definitivo porque
`security:rotation` falha fechado ate que as rotacoes sejam atestadas no
runtime.
