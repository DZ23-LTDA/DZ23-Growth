# MISSÃO — CONCLUIR, AUDITAR E ELEVAR O DZ23 A CLASSE A+++++

> Documento histórico; o produto atual não inclui n8n, app mobile nativo nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

> Substitui a missão anterior ("RECUPERAR, CONCLUIR E PUBLICAR AS
> ALTERAÇÕES LOCAIS DO DZ23"). Aquela missão **foi cumprida** na parte de
> recuperação, conclusão, versionamento e publicação do backend. Este
> documento parte do estado real verificado em **2026-08-22 04:00 UTC**.
> Não repita o trabalho já feito. Confirme os fatos antes de agir, mas
> não reabra decisões já provadas aqui.

Assuma o papel de Principal Software Engineer, Arquiteto de Software,
Product Designer, DevOps, SRE, DBA, Security Engineer e QA do DZ23
Gestão Enterprise.

---

## 1. ESTADO REAL VERIFICADO (não presuma o contrário)

### Git

| Item | Valor |
|---|---|
| Repositório | `github.com/lmpradodz23-design/dz23-ia` |
| Checkout local | `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia` |
| HEAD da branch de produção | `42b242fb` |
| Branch de integração (mesma coisa) | `integration/dashboard-command-center-local-20260821` |
| Commit anterior | `5b9b84aa` |

Não existe mais trabalho local não commitado. A árvore está limpa. Os 7
commits abaixo já estão no remoto e na branch de produção:

```
a8f34ea9  feat(dashboard): add operational command center APIs
120ee964  feat(dashboard): deliver responsive command center UI on real contracts
4021446a  test(dashboard): cover honest states, contracts and widget migration
c7c8b162  test(e2e): cover responsive dashboard journey and block service workers
058aee40  docs(dashboard): document metrics contract and rollback
3fec6924  docs(dashboard): record deploy blocker and second pre-existing failure
42b242fb  fix(config): sync Ollama keys into the env examples
```

`main` (`eb155cf8`) é ancestral da release e está **atrás** — a release
é `main` + 17 commits. `main` está obsoleta em relação à produção.

### Produção

| Alvo | App Coolify | Branch configurada | Auto-deploy | Commit no ar |
|---|---|---|---|---|
| `app` / `www` / apex | `dz23-ia:main-...` (`lplf1bpjzgj7rb5ksyp6c1p3`) | `main` ⚠️ | sim | `de2fa5ee` ⏳ |

Servidor autorizado: `150.230.85.211` (`coolify-server`), via
`ssh dz23-prod` ou `ssh -i ~/.ssh/oracle.key ubuntu@150.230.85.211`.
Coolify em `https://painel-coolify.exemplo.invalid`.

**Servidor proibido: `137.131.131.106`.** Não acesse.

### O que já foi provado (não reinvestigue)

- **Sofia**: `src/services/sofia.service.ts` **não era** código da Sofia.
  Era a camada de dados do dashboard (`getDashboardData`,
  `getSofiaMessages`, `getIntegrations`) que calculava finanças no
  navegador. Únicos consumidores: `DashboardPage.tsx` e o próprio teste.
  Foi substituída por `src/services/dashboard.service.ts`, que tipa o
  contrato do backend. O cérebro está intacto: `ai/agents/sofia.agent`,
  `services/sofia-api-client`, `services/sofia-realtime.service`,
  `services/sofia-premium-memory.service`, `components/sofia/*`,
  `types/sofia`. `cerebrosofia-app` roda em produção. **Caso encerrado.**
- **Base já atualizada**: o hotfix Ollama `5b9b84aa` já estava no
  checkout. Não houve merge, rebase nem conflito.
- **Migrations**: nenhuma nova. `db:migration:validate` → `valid: true`,
  172 migrations, zero erros. O dashboard usa `workspace_records`.

---

## 2. A ÚNICA PENDÊNCIA DE PUBLICAÇÃO

O app do frontend tem **2 alterações de configuração não aplicadas**,
feitas por alguém e nunca publicadas:

| Campo | Rodando com | Pendente |
|---|---|---|
| Commit SHA | `de2fa5ee` | → `HEAD` |

**Um "Redeploy" agora aplicaria essa troca e reconstruiria o site a
partir de `main`, que não contém nem o que está no ar.** Isso é uma
regressão. Antes de qualquer deploy do frontend:

1. Coolify → app `dz23-ia:main-...` → **Git Source**
2. **Commit SHA** = `HEAD`
3. **Save**
4. Só então **Redeploy**

Depois valide que a imagem ativa passou a ser `...:42b242fb...`.

---

## 3. VALIDAÇÃO QUE AINDA NÃO FOI FEITA

Estas exigem credencial que não estava disponível. **Não declare o
projeto validado sem elas.**

- Jornada autenticada do dashboard em produção.
- Layout nos 5 viewports: 1440×900, 1280×720, 768×1024, 390×844, 360×800.
- Sofia respondendo no dashboard com dados reais.
- Console e rede sem erros na jornada logada.

O teste já existe e está pronto: `e2e/dashboard-responsive.spec.ts`.
Ele autentica de verdade e falha se houver scroll horizontal. Rode com:

```
npm run smoke:e2e:users
```

exportando `E2E_TEST_PASSWORD` (ou `E2E_TEST_PASSWORD_FILE`) e
`E2E_ADMIN_PASSWORD` pelo wrapper seguro. Sem isso o teste se auto-pula.

---

## 4. RESULTADO DOS TESTES (linha de base honesta)

| Suíte | Resultado |
|---|---|
| Frontend (`npm run test`) | **693/693** em 180 arquivos ✅ |
| Backend (`npm --prefix backend run test`) | **2420/2430**, 6 arquivos pulados |
| Typecheck front/back | ✅ |
| Lint | ✅ 0 erros (3 warnings antigos, fora do dashboard) |
| Build de produção front/back | ✅ |
| OpenAPI | ✅ 533 rotas, artefato em dia |

As 2 falhas do backend eram os exemplos de `.env` dessincronizados do
hotfix Ollama — **corrigidas** no commit `42b242fb`.

**Falhas por lentidão de máquina, não por defeito.** Nesta estação
(Windows + OneDrive), testes que abrem subprocessos `npm` ou sobem o
app inteiro estouram o limite de 20s quando há carga em paralelo:
`platform-admin-routes`, `scripts.test.ts`, `whatsapp-runtime-status`.
Provado: revertendo só o `app.ts` para `5b9b84aa` a falha se repete
idêntica; e cada script passa quando executado direto. **Não "conserte"
isso mexendo em asserção.** Se quiser eliminar de vez, a correção
legítima é ampliar o orçamento de tempo desses arquivos, como já foi
feito em `DashboardPage.test.tsx`.

---

## 5. O QUE AUDITAR E ELEVAR AGORA

Ordem sugerida. Entregue evidência real, não afirmação.

### 5.1 Fechar o ciclo do dashboard
- Publicar o frontend (seção 2) e validar a jornada (seção 3).
- Conferir na tela real os estados: loading, empty, error, partial,
  unavailable e "Consultado em".
- Confirmar que nenhum número indisponível aparece como zero.

### 5.2 Sofia no dashboard
O contrato e a UI estão prontos; a camada da Sofia **ainda não resume o
dashboard**. Implementar usando a infraestrutura existente:
- Resumo executivo a partir de `/api/dashboard/summary`, sem inventar dado.
- Explicar variações, apontar riscos, sugerir ação.
- Respeitar tenant e permissões; ação sensível exige aprovação; registrar auditoria.
- **Ollama Cloud como prioridade, Ollama Docker local como fallback** —
  já implementado em `5b9b84aa`, reutilize.
- **Não reintroduzir**: Telefone IA antigo, Atendimento por voz antigo,
  Telnyx Voz/SIP. **Não remover Cerebrosofia.**

### 5.3 Seções do dashboard ainda não entregues
A hierarquia planejada previa, além do que existe: **Resumo executivo da
Sofia**, **Funil de vendas** e **Saúde das integrações**. Só implemente
cada uma se houver contrato real por trás. Se não houver, crie o
contrato no backend primeiro — nunca um array estático fingindo backend.

### 5.4 Auditoria de design (classe A+++++)
Alvo: usuário não técnico. Verificar em tela real, não no código:
hierarquia visual, espaçamento, tipografia, contraste WCAG AA, foco
visível, navegação por teclado, nomes acessíveis, estados que não
dependem só de cor, resumo textual dos gráficos, `prefers-reduced-motion`,
touch targets, ausência de cards repetidos, textos humanos, sem tabela
espremida, sem scroll horizontal no mobile.

### 5.5 Auditoria de integrações
Conectores em produção: Evolution API (WhatsApp), n8n, Ollama (local +
cloud), Qdrant, MinIO, sofia-speech, Cerebrosofia, Uptime Kuma,
PostgreSQL, Redis. Para cada um: está saudável? tem healthcheck? o erro
aparece para o usuário de forma útil? há retry/timeout? há observabilidade?

### 5.6 Aplicativos
Existe `apps/mobile` (Expo) e `device-hub-agent`. Auditar paridade de
contrato com a API nova e o estado de prontidão.

---

## 6. SEGURANÇA — PENDÊNCIAS ABERTAS

1. **Chave Ollama comprometida** (apareceu em conversa). Rotacionar no
   secret/env do **Coolify** e revogar a antiga. Nunca exibir o valor,
   nunca pedir no chat. Os `.env.*.example` agora trazem apenas o
   placeholder `replace-with-ollama-cloud-api-key` — nenhum segredo real
   está versionado.
2. **Senha do Coolify exposta** em captura de tela durante a operação de
   2026-08-22. Trocar.

---

## 7. REGRAS QUE CONTINUAM VALENDO

- `npm` sempre. Nunca `pnpm` ou `bun`.
- Preservar `runtime-artifacts/`.
- Nunca exibir segredo ou conteúdo de `.env`.
- Sem force push, sem `reset --hard`, sem rebase destrutivo, sem apagar worktrees.
- Publicação **só** pelo Coolify, por branch/commit rastreável. Nada de
  SCP, de editar arquivo dentro do container ou de `git pull` no container.
- Não deployar com outro deploy em andamento.
- Backend primeiro quando houver contrato novo; esperar saúde completa; frontend depois.
- Sem placeholder apresentado como real, sem métrica inventada, sem TODO/FIXME
  em caminho crítico, sem mock em produção.
- Não misturar faturamento, receita recebida, contas a receber, saldo,
  lucro e margem. **Lucro e margem não são exibidos** — não há contrato confiável.
- Autorização é do backend. Nunca confiar em `tenant_id` vindo do cliente.
- Não desativar teste nem afrouxar asserção correta para obter verde.
- Falha anterior: prove que é anterior, documente à parte, não declare tudo aprovado.

---

## 8. ROLLBACK

| Alvo | Voltar para |
|---|---|
| API | `5b9b84aa` |
| Frontend | `de2fa5ee` |

Nenhuma migration envolvida — reverter é apenas trocar a imagem. Ordem
de rollback é o inverso da publicação: **frontend primeiro**, porque a
UI nova depende de `/api/dashboard/summary`, que só existe a partir de
`42b242fb`.

Se a produção falhar: interrompa a promoção, preserve os logs, reverta
pelo Coolify, confirme a imagem anterior, valide `/api/health`,
`/api/live`, `/api/ready` e `/api/version`, documente a causa e corrija
em branch isolada.

Runbook de recuperação: `docs/coolify-redeploy-recovery-runbook.md`.
Contrato e métricas do dashboard: `docs/dashboard-command-center.md`.

---

## 9. RELATÓRIO FINAL ESPERADO

1. Branch e commit publicados em cada app;
2. Imagens ativas;
3. Evidência da jornada autenticada (não basta HTTP 200);
4. Evidência nos 5 viewports;
5. Estado da Sofia no dashboard;
6. Achados da auditoria de design, com antes/depois;
7. Achados da auditoria de integrações;
8. Testes executados e resultados reais;
9. Falhas anteriores, separadas das regressões;
10. Rollback registrado;
11. Riscos remanescentes;
12. **O que não pôde ser comprovado, e por quê.**

Não declare 100% concluído enquanto houver etapa externa pendente.
