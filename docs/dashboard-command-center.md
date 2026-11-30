# Dashboard — Central de Comando Operacional

Referência do contrato, das métricas e do rollback do dashboard
autenticado. Escrito no bloco de integração
`integration/dashboard-command-center-local-20260821`, sobre a base
`5b9b84aaf180531cedd3205be1249d594cba6703`.

## 1. Contrato

Endpoint único: `GET /api/dashboard/summary`.

| Parâmetro | Regra |
|---|---|
| `companyId` | Opcional. Resolvido contra o contexto de associação do chamador; nunca aceito como verdade. |
| `from` / `to` | ISO 8601 com offset. Padrão: últimos 180 dias. Máximo 366 dias. |
| `timezone` | IANA, validado. Padrão `UTC`. |
| `page` / `pageSize` | Paginação de atividades recentes. `pageSize` máximo 100. |

`contractVersion` é `2026-08-15`. O corpo carrega `definitions`, com a
definição textual de cada métrica, para que o significado viaje junto
com o número.

## 2. Métricas e o que elas não são

| Chave | Definição |
|---|---|
| `contacts_created` | Contatos cujo `createdAt` cai no período. |
| `open_deals` | Negócios cujo status canônico não é ganho, perdido ou fechado. |
| `revenue_received` | Lançamentos de entrada com status canônico de recebido e data de pagamento válida dentro do período. |
| `receivables_open` | Lançamentos de entrada com status canônico em aberto ou vencido. |
| `tasks_open` | Tarefas cujo status canônico não é concluída ou fechada. |
| `automations_configured` | Automações configuradas. |

Separações que o contrato preserva deliberadamente:

- **Receita recebida** (`revenue_received`) não é **contas a receber**
  (`receivables_open`).
- **Fluxo líquido** (`financeOverview.netCashFlow`) é movimentação, e
  **não** é saldo bancário, receita contábil, lucro ou margem. A UI
  repete isso em texto: "Saldo líquido não representa lucro."
- **Lucro e margem não são expostos**, porque não existe contrato
  confiável para eles.

## 3. Autorização

A autorização é do backend, não da interface.

- `requireAuthentication` e `requirePermission('workspace:data:read')`
  sobre o escopo já resolvido.
- Cada dataset tem uma capacidade por papel. O dataset que o ator não
  pode ler **não é carregado** — retorna `status: "unavailable"` com
  `reasonCode: "PERMISSION_DENIED"`.
- Toda leitura é escopada por `tenantId` + `companyId`.

## 4. Estados

Dado ausente, negado ou com falha nunca vira zero.

| Estado | Comportamento |
|---|---|
| loading | Skeletons por seção. |
| partial | Aviso `role="status"`; valores disponíveis seguem reais. |
| unavailable | Seção declara a indisponibilidade e diz que nada foi substituído por zero. |
| error | `role="alert"` com ação "Tentar novamente"; nenhum número é inventado. |
| empty | Estado vazio explícito, distinto de erro. |
| atualização | `generatedAt` exibido como "Consultado …". |

## 5. Sofia — registro da migração

`src/services/sofia.service.ts` **não era** código da Sofia. Era a
camada de dados do dashboard (`getDashboardData`, `getSofiaMessages`,
`getIntegrations`) que calculava agregados financeiros no navegador a
partir de listas do `DataProvider`. Seus únicos consumidores eram
`DashboardPage.tsx` e o próprio teste.

Foi substituído por `src/services/dashboard.service.ts`, que tipa o
contrato do backend em vez de recalcular no cliente.

O cérebro da Sofia permanece intacto e ligado: `ai/agents/sofia.agent`,
`services/sofia-api-client`, `services/sofia-realtime.service`,
`services/sofia-premium-memory.service`, `components/sofia/*` e
`types/sofia`. Em produção, `cerebrosofia-app` segue no ar. Não houve
remoção silenciosa de funcionalidade e não restou import quebrado.

## 6. Migrations

Nenhuma. O dashboard consome `workspace_records` já existente.

## 7. Rollback

Estado de produção registrado antes da publicação:

| Alvo | App Coolify | Imagem ativa |
|---|---|---|
| `api.dz23.com.br` | `dz23-api-production` (`ilpq1qfz496ec30yng1eg14g`) | `ilpq1qfz496ec30yng1eg14g:5b9b84aaf180531cedd3205be1249d594cba6703` |
| `app.dz23.com.br`, `www.dz23.com.br`, `dz23.com.br` | `dz23-iamain` (`lplf1bpjzgj7rb5ksyp6c1p3`) | `lplf1bpjzgj7rb5ksyp6c1p3:de2fa5eec595baf5a4492a25da81a70fb9f62981` |

Procedimento, se a produção falhar:

1. Interromper a promoção; não publicar o frontend se a API não estiver
   saudável.
2. Preservar os logs do deployment antes de qualquer ação.
3. Reverter pelo Coolify, redeployando o commit anterior da tabela acima
   (a imagem é marcada pelo SHA, então o alvo é inequívoco).
4. Confirmar que a imagem ativa voltou ao SHA anterior.
5. Validar `/api/health`, `/api/live`, `/api/ready` e `/api/version`, e
   conferir que `build` reporta o SHA anterior.
6. Documentar a causa e corrigir em branch isolada.

Riscos do rollback: nenhuma migration está envolvida, então a reversão
é apenas de imagem. Reverter a API sem reverter o frontend deixaria a
UI nova consumindo uma API sem `/api/dashboard/summary`; por isso a
ordem de publicação é backend primeiro e a de rollback é frontend
primeiro.

## 8. Bloqueio de publicação — configuração de branch no Coolify

Levantado no servidor autorizado `150.230.85.211` (leitura apenas):

| App Coolify | Domínios | Branch configurada | Auto-deploy | Imagem ativa |
|---|---|---|---|---|
| `dz23-ia:main-lplf1bpjzgj7rb5ksyp6c1p3` | `app`, `www`, apex | **`main`** | **sim** | `de2fa5ee` |

O commit que a produção está servindo no frontend (`de2fa5ee`) **não
está em `main`** — ele pertence à linhagem da release. Como esse app tem
auto-deploy ligado apontando para `main`, qualquer push em `main`
publica um frontend que não contém o trabalho da release, o que
regrediria a produção.

Consequência para este bloco: integrar na branch de produção não coloca
o dashboard no ar, porque o app do frontend não observa essa branch.
Colocar no ar exige uma decisão de operador sobre qual branch o app
`dz23-ia:main-...` deve seguir. Isso não é uma alteração de código e não
foi feita aqui.

## 9. Lacunas anteriores, não introduzidas aqui

`npm --prefix backend run test` falha em `tests/scripts.test.ts >
validates env examples through npm script`, porque os exemplos de
ambiente ficaram dessincronizados do hotfix Ollama:

- `.env.example`, `.env.development.example` e `.env.production.example`
  têm `OLLAMA_API_KEY` vazio, e o validador exige um texto contendo
  `placeholder` ou `replace-with`. **Nenhum segredo real está
  versionado** — os valores estão vazios.
- `.env.staging.example` não declara `OLLAMA_CLOUD_URL`,
  `OLLAMA_CLOUD_MODEL` nem `OLLAMA_API_KEY`.

Nenhum desses arquivos é tocado por este bloco. A correção envolve
decidir os valores de staging e conversa com a rotação da chave Ollama,
que deve ocorrer no secret do Coolify — por isso foi deixada fora deste
escopo e registrada aqui.

Também falha `tests/platform-admin-routes.test.ts > serves the Admin
Master endpoints with canonical envelopes`, por estourar o limite de 20s
nesta máquina. Provado anterior: revertendo apenas `backend/api/src/app.ts`
para `5b9b84aa`, de modo que a rota do dashboard não é registrada, a
falha se repete de forma idêntica (1 falha, 9 passes, ~20,7s). Portanto
não é regressão deste bloco.
