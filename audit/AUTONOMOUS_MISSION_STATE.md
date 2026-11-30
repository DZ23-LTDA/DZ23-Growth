# AUTONOMOUS_MISSION_STATE

mission_id: dz23-post-audit-hardening-2026-09-06
objetivo: Hardening pós-auditoria do DZ23 com foco em segurança, isolamento,
  recuperação, observabilidade, QA seguro e redução de superfície sem tocar
  dados reais de clientes.
norte_do_produto: Sistema Operacional Empresarial com IA; núcleo universal,
  aplicativos modulares, implantação adaptativa por segmento, Marketplace e
  Sofia transversal. Contrato canônico em `docs/PRODUCT_NORTH_STAR.md`.
estado: ACTIVE
iteracao: 10
inicio: 2026-09-06T00:00Z
ultimo_heartbeat: 2026-09-09T14:08Z
ultimo_progresso_real: 2026-09-09T14:08Z  (Retomada autorizada: PostgreSQL QA real, restore e RLS aprovados; finding de unicidade nullable corrigido; handshakes Meta/Evolution/SMTP auditados sem outbound; backup pré-publicação concluído. Release continua bloqueada por attestations de rotação e identidade QA controlada.)

## criterios_de_aceite
- CA1  repositorio, remoto, runtime e evidencias reconciliados sem drift
- CA2  tablespace / RLS / grants / RBAC / ABAC auditados por classe de tabela
- CA3  QA segura autenticada em fluxo real sem mutar dados de cliente
- CA4  integracoes classificadas honestamente por health / handshake / evidencia
- CA5  restore drill nao destrutivo comprovado em banco temporario isolado
- CA6  backups e off-site preparados ou bloqueio externo documentado
- CA7  superfícies Coolify / Traefik avaliadas sem perder acesso autorizado
- CA8  containers órfãos/alheios classificados com prova e sem remoção apressada
- CA9  gates npm relevantes, security review, OpenAPI, migrations e secrets pass
- CA10 auditorias independentes consolidadas em `audit/FINAL_THREE_AGENT_REVIEW.md`

## tarefa_atual
Ondas 3–6 estão `COMPLETE_LOCAL`. A missão permanece ativa e a release permanece
 `NOT READY` somente pelos gates externos listados abaixo; produção não foi usada
 como substituto de QA e nenhum outbound real foi repetido.

## retomada_autorizada_2026_09_09_14_06Z

- Retomada confirmada no `HEAD f6e8b0c0511444dc57f25a83819ce8b7275416c6`,
  branch `release/dz23-nichos-field-20260815`, worktree inicialmente limpo e 40
  commits à frente do origin.
- PostgreSQL 18 QA foi provisionado sem cópia de produção, com container/volume
  novos e labels exclusivos, banco vazio e URLs separadas para `qa_migration`,
  `qa_runtime` e `qa_scheduler`; todas as roles de aplicação ficaram
  `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`.
- Resultado final do gate: migrations `191/191`, restore administrativo isolado
  `188/188` tabelas e `191/191` entradas do ledger, suíte adversarial `19 PASS`,
  `3 SKIP` fora do escopo das URLs fornecidas. Container e volume QA foram
  destruídos somente após validação da label; nenhum recurso anterior foi tocado.
- O gate revelou e corrigiu uma falha real na migration Inbox: `NULLS NOT
  DISTINCT` limitava cada conversa/canal a um único registro sem ID externo.
  IDs de provedor continuam únicos quando presentes, enquanto mensagens e
  conversas locais sem ID externo podem coexistir. O cleanup do teste append-only
  agora usa exclusivamente a URL de migration e não amplia privilégios runtime.
- Integrações, sem exibir segredos: Meta `CONNECTED`, configuração completa,
  webhook/assinatura completos e rota tenant-scoped ativa; Evolution tenant
  instance `open` e webhook/eventos/segredo completos, porém rota inativa e sem
  inbound/outbound recente; SMTP autenticou por TLS (`verify=PASS`) sem envio.
  Evidência histórica não foi declarada QA e nenhum cliente/destino foi contatado.
- Gates capturados nesta retomada: frontend `204/204` arquivos e `828/828` testes,
  build/bundle/rotas/browser/artefato/responsividade PASS; backend `424` arquivos
  e `2744` testes PASS, `9` arquivos/`12` testes externos SKIP, lint/typecheck/build
  PASS, OpenAPI `565` paths, secrets/examples/migrations PASS e npm audits
  frontend/backend com `0` vulnerabilidades. TLS `3/3`, smoke público `25/25`,
  DR readiness `67/67` e PWA `8/8` passaram contra o runtime pré-release.
- Recurso Coolify reconciliado por label/domínio: API
  `ilpq1qfz496ec30yng1eg14g` (`api.dz23.com.br`) e frontend
  `lplf1bpjzgj7rb5ksyp6c1p3` (`app.dz23.com.br`, `www.dz23.com.br`,
  `dz23.com.br`). Runtime pré-release preservado: API
  `ca514b5bf73ce1f0300f503a0bc63a1002745885`, frontend
  `7f6ae56d96ee83ff4dbbd72deb97ed1be34bd249`.
- Backup pré-publicação foi concluído com retenção `9999`, sem expirar nenhum
  backup anterior: `/home/ubuntu/dz23-backups/20260909T140727Z`, build rollback
  `ca514b5b`, migration count `184`; os seis itens do `SHA256SUMS` passaram.

### gates_externos_impeditivos_confirmados

1. `SECRET_ROTATION_ATTESTATIONS`: faltam attestations `provider_verified`
   vigentes para `ai-providers,core,email,evolution,meta-whatsapp,n8n,oauth,
   observability,stripe,twilio,web-push,woovi`; `qdrant` está vigente até
   `2026-11-07T21:20:00Z`. Enquanto faltar qualquer escopo obrigatório, deploy é
   proibido pelo gate; não se deve fabricar ledger nem reutilizar segredo antigo.
2. `QA_RELEASE_IDENTITY_JSON`: fornecer no cofre/runtime, não no Git, exatamente
   um bundle controlado no formato
   `{"marker":"QA","login_email":"<email QA>","login_password_secret_ref":"<referência no cofre>","whatsapp_e164":"<E.164 QA>","delivery_email":"<email QA>"}`.
   Esse é o único dado humano necessário para provar delivery Meta/Evolution/e-mail
   e smoke autenticado sem contatar clientes. Nenhum valor não marcado `QA` será usado.

Estado desta retomada: **RELEASE NOT READY / DEPLOY BLOQUEADO** até os dois gates
externos acima ficarem verdes. Trabalho independente, backup, auditorias e push
normal continuam autorizados; promoção não.

### publicação_git_e_controle_de_promocao

- Commit de correção/evidência: `93f12d6d` (`fix: close release database gates`).
- Push normal concluído ao `origin/release/dz23-nichos-field-20260815`:
  `7f6ae56d..93f12d6d`; nenhum force/rebase/amend foi usado.
- Verificação pós-push confirmou que Coolify não autopromoveu: frontend continua
  saudável em `7f6ae56d` e API saudável em `ca514b5b`. Logo, backup/rollback e
  dados foram preservados, migrations de produção continuam `184/184` e as sete
  novas migrations não foram aplicadas enquanto os gates críticos estão vermelhos.
- Próxima e única intervenção externa coordenada: registrar
  `RELEASE_EXTERNAL_GATE_BUNDLE_JSON` no cofre do operador com valor
  `{"rotation_attestation_ids":{"ai-providers":"<uuid>","core":"<uuid>","email":"<uuid>","evolution":"<uuid>","meta-whatsapp":"<uuid>","n8n":"<uuid>","oauth":"<uuid>","observability":"<uuid>","stripe":"<uuid>","twilio":"<uuid>","web-push":"<uuid>","woovi":"<uuid>"},"qa_identity":{"marker":"QA","login_email":"<email QA>","login_password_secret_ref":"<referência no cofre>","whatsapp_e164":"<E.164 QA>","delivery_email":"<email QA>"}}`.
  Cada UUID deve apontar para receipt `provider_verified` vigente no ledger; não
  basta preencher placeholders. Após isso, rerodar gates, backup incremental,
  migrations e deploy reversível antes dos smokes autenticados/delivery.

## ponto_de_partida_confirmado
- host autorizado: `coolify-server` (servidor antigo, desativado na F0) / alias `dz23-prod`
- checkout: `/home/ubuntu/dz23-codex-current`
- repo: `git@github.com:lmpradodz23-design/dz23-ia.git`
- branch: `release/dz23-nichos-field-20260815`
- HEAD e origin sincronizados no início: `7922e7685cd4ba7e74eb2591ac5583c5613a41a5`
- superfície pública e runtime já comprovados saudáveis no audit anterior
- não tocar `137.131.131.106`

## estado_reconciliado_inicial
- `docs/dz23-transformation/BACKLOG.md` não tem P0/P1 de produto pendente.
- O ciclo anterior concluiu a auditoria final e a missão de produto; este ciclo
  é novo e separado.
- O relatório profundo do servidor e sites já registrou os gaps históricos:
  Coolify em `:8000`, backups apenas locais, confirmação de RLS multi-tenant,
  containers possivelmente órfãos e `:8080` publicado no host.
- O runtime convergiu para `ca514b5bf73ce1f0300f503a0bc63a1002745885` em
  produção; a API nova ficou saudável, `production:check` passou e
  `db:migration:status` reportou `184/184` com `pending=0`.
- O snapshot vivo do catálogo PostgreSQL foi gerado no container produtivo
  `dz23_app` sem tenant/company context no sessão introspectiva, com 172
  tabelas, 69 RLS/forced e 103 policyless.
- O drill isolado de restore do backup local `20260906T062302Z` foi aprovado
  em PostgreSQL 18, com o primeiro replay em PostgreSQL 16 registrando
  incompatibilidade de formato e limpeza dos recursos temporários após a
  validação.

## prioridades_iniciais
1. Deep classify tables by ownership / RLS / grants / tenant escape / BU scope.
2. Build a safe QA strategy and validate authenticated flows without mutating
   production customer data.
3. Validate integrations honestly with handshake and evidence only.
4. Prove a non-destructive backup restore drill into isolated temporary infra.
5. Audit Coolify/Traefik exposure without locking out access.
6. Classify suspected orphan containers by owner, traffic, volumes and labels.
7. Run relevant npm quality/security gates from a safe workspace.
8. Verify observability, rollback and safe production smokes after any deploy.

## bloqueios_conhecidos
- Nenhum bloqueio externo confirmado no início do novo ciclo.
- Qualquer credencial ausente, conta QA inexistente ou off-site indisponível deve
  ser registrado como bloqueio externo específico, sem inventar evidência.
- `BLOCKED_EXTERNAL`: as três URLs do banco isolado (`RLS_DATABASE_INTEGRATION_URL`,
  `RLS_SCHEDULER_DATABASE_INTEGRATION_URL` e
  `RLS_MIGRATION_DATABASE_INTEGRATION_URL`) não estão presentes nesta sessão.
  O teste `database-rls-inbox.integration.test.ts` está implementado e coleta
  prova de FORCE RLS, ataque cross-scope, CAS concorrente e idempotência
  concorrente, mas ficou corretamente skipped (1/1) até existir banco QA com
  papéis separados. Nenhum banco/volume produtivo foi usado como substituto.
- `BLOCKED_EXTERNAL`: não há nesta sessão credenciais/instâncias QA controladas
  de Meta WhatsApp, Evolution, Resend/SMTP, nem destinos de teste autorizados.
  Portanto assinatura/normalização/outbound são comprovados por testes locais,
  mas entrega E2E real não é alegada e nenhum contato real foi acionado.
- `BLOCKED_EXTERNAL`: Instagram, Facebook, Telegram e SMS não têm integração
  operacional completa/credenciais verificáveis nesta missão; health retorna
  `never_configured` com `BLOCKED_EXTERNAL`, sem simulação de sucesso.
- `BLOCKED_EXTERNAL`: CodeRabbit CLI 0.7.6 foi validado, mas a sessão não está
  autenticada. O fluxo de login externo não foi autorizado; nenhuma revisão
  manual é atribuída ao CodeRabbit.
- `BLOCKED_EXTERNAL`: os três checks públicos do PWA não puderam ser renovados
  sem atingir a superfície pública atual. Os cinco checks locais passaram; smoke
  público/TLS/deploy foram corretamente omitidos até existir alvo QA autorizado.

## regras
- Não imprimir segredos.
- Não usar SSH.
- Não tocar dados reais de cliente.
- Não reduzir portas, remover containers ou alterar policies sem prova e
  caminho de rollback.
- Commits pequenos, revisáveis, com push apenas após gates verdes.
- Deploy apenas pelo mecanismo Coolify local já aprovado, com rollback
  preservado e verificação de produção.

## próximos_passos
1. Executar a migration 189 e os testes adversariais RLS em PostgreSQL QA
   isolado com app/migration/scheduler roles separados; nunca usar produção.
2. Executar E2E controlado Meta/Evolution/e-mail somente com instâncias QA e
   destinatários autorizados, comprovando mídia, dedupe e delivery callbacks.
3. Autenticar a revisão automatizada somente com autorização explícita e executar
   smoke/validação visual em ambiente QA, nunca usando produção como substituto.
4. Reavaliar `NOT READY` somente depois desses bloqueios externos, com rollback
   confirmado antes de qualquer push/deploy.
