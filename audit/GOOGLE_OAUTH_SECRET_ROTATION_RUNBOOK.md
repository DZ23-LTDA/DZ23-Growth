# Runbook de rotação do segredo OAuth do Google — DZ23 principal

Estado: **READY** (preparado, não executado). Data: 2026-08-27.

## Por que está READY e não executado

A rotação exige console administrativo do Google Cloud no projeto
`638003907971`. Esta sessão não tem esse acesso. Conforme a instrução, **não se
rotaciona automaticamente sem acesso administrativo**: o runbook fica pronto e a
execução é do dono do projeto.

## Estado atual verificado em produção

| Campo | Valor |
|---|---|
| `GOOGLE_CLIENT_ID` | `638003907971-…` (prefixo; valor completo só no Coolify) |
| `GOOGLE_CLIENT_SECRET` | definido, não exibido |
| `GOOGLE_REDIRECT_URI` | `https://dz23.com.br/auth/callback/google-calendar` |
| Callback ao vivo | HTTP 302 → `https://app.dz23.com.br/settings/integrations/oauth/callback` |
| Parâmetros preservados | sim (`code` e `state` chegam íntegros) |

O segredo vive apenas em variável de ambiente do Coolify. Não está em nenhum
arquivo do repositório — conferido por varredura de segredos.

## Sequência de rotação sem derrubar integração

O ponto que quebra rotações mal feitas: o Google permite **dois segredos ativos
ao mesmo tempo** para o mesmo client. Use isso.

1. **Criar o novo segredo** no console, sem apagar o antigo.
   Google Cloud → APIs e Serviços → Credenciais → o client OAuth →
   *Add secret*. Os dois passam a valer.
2. **Gravar o novo no Coolify** substituindo `GOOGLE_CLIENT_SECRET`.
   Nunca colar segredo em log, terminal compartilhado, commit ou issue.
3. **Reimplantar a API** e esperar `health` e `readiness` responderem.
4. **Provar com um fluxo real de consentimento**: iniciar uma conexão de Google
   Calendar pela tela de integrações e concluir até o callback devolver sucesso.
   Reimplantar sem provar o fluxo é o erro clássico — o segredo errado só
   aparece no primeiro consentimento, que pode demorar dias.
5. **Só então apagar o segredo antigo** no console.
6. Conferir que nenhuma integração existente caiu: os *refresh tokens* já
   emitidos continuam válidos após troca de segredo, mas a renovação usa o
   segredo atual — por isso o passo 4 é obrigatório antes do passo 5.

## Reversão

Entre os passos 2 e 5 o segredo antigo ainda vale. Reverter é regravar o valor
antigo no Coolify e reimplantar. Depois do passo 5 não há reversão: só resta
criar outro segredo e repetir.

## Janela recomendada

Fora do horário comercial brasileiro. A renovação de token do Calendar acontece
de forma assíncrona; uma falha no meio do expediente aparece como agendamento que
não sincroniza, com diagnóstico demorado.
