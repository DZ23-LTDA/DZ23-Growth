> **ARQUIVADO (F0-B8, 2026-11-30) — DEC-54: o app de celular não faz parte da v1.**
> Este documento é histórico. As rotas `/api/mobile/auth/{login,google,apple,refresh,logout}` e o
> cliente `MobileAuthApiClient` foram removidos do backend e do pacote `@dz23/api-client`; nenhum
> estado abaixo vale como pendência da v1. Original em `audit/MOBILE_STATE.md` até o commit `a40e04f1`.

# Estado do aplicativo móvel — DZ23 principal

Data: 2026-09-04. Os quatro estados abaixo são **separados de propósito**: código
pronto não é build feito, build feito não é aparelho testado, e aparelho testado
não é loja publicada. Misturá-los é como um projeto se declara pronto sem estar.

## 1. CÓDIGO

| Campo | Valor |
|---|---|
| `MOBILE_CODE_STATE` | **PASS** |
| `MOBILE_LINT` | PASS (`expo lint`, 0 erros) |
| `MOBILE_TYPECHECK` | PASS (`tsc --noEmit`, 0 erros) |
| `MOBILE_SCREEN_TESTS` | PASS — 19 testes, 6 telas |
| `MOBILE_TEST_TOTAL` | PASS — 7 arquivos, 45 testes |
| `MOBILE_EXPO_DOCTOR` | PASS — 20/20 checks |
| `MOBILE_WEB_EXPORT` | PASS — 8 rotas estáticas |

As seis telas são `index` (entrada), `menu`, `atendimento`, `operacao`, `sofia`
e `equipe-campo`. As cinco autenticadas passam por três provas cada: manda para a
entrada sem sessão, **não** redireciona enquanto a sessão carrega, e aparece com
sessão. A segunda prova é a que importa mais e a menos óbvia — redirecionar
durante o carregamento expulsaria quem já está logado.

As telas renderizam de verdade em jsdom via `react-native-web`, que já era
dependência do projeto: é o mesmo caminho de `expo start --web`, não um simulador
inventado para o teste.

## 2. ATUALIZAÇÃO REMOTA (EAS Update)

| Campo | Valor |
|---|---|
| `MOBILE_OTA_CONFIG_STATE` | **PASS** (configuração e prebuild) |
| `MOBILE_OTA_PUBLISHED` | **EXTERNAL_PENDING** |

Configurado: dependência nativa `expo-updates`, `runtimeVersion.policy = appVersion`,
`updates.url = https://u.expo.dev/e162d2be-…`, `fallbackToCacheTimeout = 0`,
`checkAutomatically = ON_LOAD`. Três canais separados por perfil:
`development`, `preview`, `production`.

A política `appVersion` é a escolha correta aqui: impede que uma atualização
remota chegue a um binário cuja versão nativa não a suporta. O preço é que toda
mudança de código nativo exige novo build — o que é exatamente o comportamento
desejado.

O prebuild Android isolado comprovou `expo.modules.updates.ENABLED=true` e a URL
do projeto no manifesto gerado. Nenhuma atualização OTA foi publicada.

## 3. BUILD

| Campo | Valor |
|---|---|
| `MOBILE_BUILD_STATE` | **ANDROID_PASS / IOS_EXTERNAL_PENDING** |
| `MOBILE_BUILD_PROFILES` | PASS (configuração) — `development`, `preview`, `production` |
| `MOBILE_BUNDLE_ID` | `br.com.dz23.app` (iOS e Android, idênticos) |
| `MOBILE_VERSION` | `1.0.0` |

O Android de produção `a7fbf066-201d-4fc3-a955-ab06d45d58d0` terminou como
`versionCode 9`. O arquivo de origem tinha 3,1 MB, sem histórico Git, ambientes,
credenciais ou binários antigos. O AAB foi validado com Bundletool 1.18.3,
`jarsigner` e JDK Temurin 17 verificados por SHA-256: pacote
`br.com.dz23.app`, assinatura íntegra e mesma chave do build histórico, todas as
permissões necessárias de localização/foreground service e nenhuma das
permissões proibidas auditadas. SHA-256 do AAB:
`AC8E96693215C913FA09C4423EB3FDD63FA519034172521E5FA383ED92EE8AB1`.

O iOS ainda não possui build atual. Há credenciais remotas, porém o EAS exige
login Apple interativo para validar o certificado de distribuição; nenhum Apple
ID, senha ou 2FA foi capturado nesta execução.

## 4. APARELHO E LOJA

| Campo | Valor |
|---|---|
| `MOBILE_DEVICE_TEST_STATE` | **EXTERNAL_PENDING** |
| `MOBILE_STORE_STATE` | **EXTERNAL_PENDING** |

Nenhum teste em aparelho físico foi executado — esta sessão não tem aparelho.
O envio Google foi tentado somente com o AAB inspecionado, usando uma Service
Account local válida sem copiar seu conteúdo para o Git. A submissão
`a34238b2-809d-420c-92ee-3957c045ef1e` para a faixa `internal` terminou
`ERRORED`: o Google recusou a operação porque a Google Play Android Developer
API está desativada no projeto Cloud `876774427487`. A Service Account também
não possui `serviceusage.services.get/enable`, portanto não pode habilitar a API
por conta própria. O binário não foi aceito pela Play Console. A sessão Chrome
está logada, mas o controle automatizado não recebeu autorização porque a
política administrativa do navegador não pôde ser verificada; essa proteção não
foi contornada. Após um administrador habilitar `androidpublisher.googleapis.com`
no projeto correto e a mudança propagar, a submissão poderá ser repetida uma vez.

## Por que nada aqui é PASS por otimismo

O que dependia de código e de configuração está provado e roda em portão. O que
depende de credencial EAS, de aparelho físico e de revisão de loja está marcado
como pendência externa — não como aprovado, e não como falha. São coisas
diferentes e o relatório final as mantém diferentes.
