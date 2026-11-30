# Secure Production Smoke Runbook

Este runbook descreve como executar os smokes autenticados finais sem imprimir
senha, token, cookie ou secret.

## Principios

- Nunca passar senha diretamente no comando.
- Nunca commitar arquivos de credenciais.
- Criar arquivo temporario local, usar uma vez e remover ao final.
- Se houver `LOGIN_BRUTE_FORCE_BLOCKED`, aguardar a janela operacional de 15
  minutos e tentar uma unica vez novamente.
- Nao reduzir rate limit e nao limpar banco para passar smoke.

## Smoke Autenticado Com Prompt Seguro

Use o wrapper local abaixo quando estiver em uma maquina operacional segura. Ele
le a senha com prompt oculto, grava um arquivo temporario fora do repositorio,
executa o smoke escolhido e remove o arquivo ao final. O valor da senha nao deve
ser digitado no comando, colado em chat, salvo em docs ou commitado.

Route audit autenticado:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode route-audit `
  -Email "<email-operacional>" `
  -AppBaseUrl "https://app.dz23.com.br" `
  -PublicBaseUrl "https://dz23.com.br" `
  -ApiBaseUrl "https://api.dz23.com.br"
```

E2E autenticado:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode e2e-production-smoke `
  -Email "<email-operacional>" `
  -AppBaseUrl "https://app.dz23.com.br" `
  -ApiBaseUrl "https://api.dz23.com.br"
```

Dry-run sem login real:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode route-audit `
  -Email "e2e@example.invalid" `
  -DryRun
```

Para validar especificamente o caminho `E2E_AUTH_PASSWORD_FILE`, use um arquivo
temporario fake fora do repositorio e apague ao final. Nao use senha real em
dry-run.

## Arquivo Temporario De Senha Manual

No PowerShell operacional, criar a senha em arquivo temporario fora do
repositorio somente se nao for usar o wrapper acima:

```powershell
$passwordFile = Join-Path $env:TEMP "dz23-go-live-password.txt"
Set-Content -LiteralPath $passwordFile -Value "<senha-operacional>" -NoNewline
```

O valor acima deve ser digitado apenas no shell operacional seguro. Nao colar
em chat, issue, docs ou commit.

## Smoke E2E Frontend

```powershell
$env:E2E_AUTH_EMAIL = "<email-operacional>"
$env:E2E_AUTH_PASSWORD_FILE = $passwordFile
npm run smoke:e2e:prod
Remove-Item Env:E2E_AUTH_EMAIL -ErrorAction SilentlyContinue
Remove-Item Env:E2E_AUTH_PASSWORD_FILE -ErrorAction SilentlyContinue
```

Valida:

- login real
- `/api/auth/me`
- `/api/auth/sessions`
- Admin Master
- Sofia
- Billing/License
- Stripe checkout
- refresh
- logout
- `/api/auth/me` apos logout `401`

## Usuario E2E Operacional Sem Senha Fixa

Quando nao houver uma senha operacional segura disponivel, use o comando oficial
do backend para criar um usuario E2E temporario com plano Enterprise ativo. A
senha deve ser gerada em memoria no shell operacional e removida ao final. Nao
usar senhas coladas em chat como credencial permanente.

Fluxo recomendado:

1. localizar o container atual da API no Coolify/host;
2. gerar uma senha forte em memoria;
3. executar `npm run test-user:upsert` dentro do container com as envs
   `TEST_USER_*`;
4. rodar `npm run smoke:e2e:prod` usando `E2E_AUTH_EMAIL` e
   `E2E_AUTH_PASSWORD` somente no ambiente do processo;
5. executar `npm run test-user:cleanup` dentro do container para revogar o
   acesso temporario;
6. remover as envs locais imediatamente apos o smoke.

O comando `test-user:upsert` imprime e-mail mascarado, tenant/company slug,
membership e plano, mas nunca imprime senha, hash, token ou cookie.

O comando `test-user:cleanup` aceita apenas e-mails operacionais no formato
`e2e+...@dz23.com.br`. Ele nao apaga dados de negocio: em uma unica transacao,
revoga credencial e sessoes, inativa memberships, cancela assinatura/licenca
de teste, faz soft-delete do workspace E2E e inativa company, tenant e usuario
temporarios. O escopo precisa ter e-mail e slugs E2E, billing customer com
`metadata.source=operational_test_user`, nenhuma membership de outro usuario e
nenhuma company nao marcada. Qualquer divergencia aborta toda a limpeza, sem
alteracoes parciais. Em producao exige `TEST_USER_CLEANUP_CONFIRM=yes`.

Validado em producao controlada em 2026-07-07: usuario E2E criado com plano
Enterprise ativo, `npm run smoke:e2e:prod` retornou 4/4 testes OK e as variaveis
locais foram removidas ao final.

## Smoke Backend Direto

```powershell
$env:API_BASE_URL = "https://api.dz23.com.br"
$env:AUTH_EMAIL = "<email-operacional>"
$env:AUTH_PASSWORD_FILE = $passwordFile
npm --prefix backend run production:smoke
Remove-Item Env:API_BASE_URL -ErrorAction SilentlyContinue
Remove-Item Env:AUTH_EMAIL -ErrorAction SilentlyContinue
Remove-Item Env:AUTH_PASSWORD_FILE -ErrorAction SilentlyContinue
```

Valida:

- health/live/ready/version
- billing plans
- login
- auth me/sessions
- license status/features/limits/check-feature
- Sofia chat
- refresh/logout

## Smoke De Versao Publica

Por padrao, `npm run smoke:version` compara `/api/version` com o `HEAD` local
do Git ou com `API_EXPECTED_BUILD_SHA`, quando definido. Isso deve falhar se a
API publica estiver atrasada em relacao a um commit funcional.

Quando o repositorio local tiver avancado apenas com arquivos que nao entram no
runtime da API, como documentacao, scripts operacionais locais, E2E ou CI, use a
flag abaixo para aceitar somente esse caso restrito:

```powershell
$env:API_ALLOW_NON_API_RUNTIME_AHEAD = "true"
npm run smoke:version
Remove-Item Env:API_ALLOW_NON_API_RUNTIME_AHEAD -ErrorAction SilentlyContinue
```

O comando continua falhando se o build publico nao for ancestral do `HEAD` local
ou se qualquer arquivo alterado desde o build publico fizer parte do runtime da
API. A env antiga `API_ALLOW_DOCS_ONLY_AHEAD=true` continua aceita apenas como
alias de compatibilidade.

## Gate Go-Live Final

Rodar apenas depois que a rotacao de secrets tiver sido feita fora do chat:

```powershell
$env:AUTH_EMAIL = "<email-operacional>"
$env:AUTH_PASSWORD_FILE = $passwordFile
$env:SECRET_ROTATION_ATTESTED_AT = (Get-Date).ToUniversalTime().ToString("o")
$env:SECRET_ROTATION_ATTESTED_SCOPES = "<comma-separated-explicit-rotated-scopes>"
npm run go-live:validate
Remove-Item Env:AUTH_EMAIL -ErrorAction SilentlyContinue
Remove-Item Env:AUTH_PASSWORD_FILE -ErrorAction SilentlyContinue
Remove-Item Env:SECRET_ROTATION_ATTESTED_AT -ErrorAction SilentlyContinue
Remove-Item Env:SECRET_ROTATION_ATTESTED_SCOPES -ErrorAction SilentlyContinue
```

Use escopos explicitos como padrao operacional, por exemplo os escopos ativos
reportados por `npm run security:rotation-plan`: `ai-providers`, `core`,
`email`, `meta-whatsapp`, `oauth`, `observability`, `stripe`
e `web-push`. O valor especial `all` so deve ser usado em emergencia
operacional controlada quando o checklist privado provar que todos os escopos
ativos foram rotacionados e os valores antigos foram revogados nos provedores.

## Limpeza Final

```powershell
Remove-Item -LiteralPath $passwordFile -Force
```

Confirmar que `git status --short` nao mostra nenhum arquivo de credencial.
