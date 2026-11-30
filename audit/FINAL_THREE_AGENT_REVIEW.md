# Final Three-Review Consolidation — draft as of 2026-09-06

This document consolidates the current hardening evidence into three review
lenses. It is not a final completion claim. The remaining blockers are
explicitly external and listed at the end.

## 1) Architecture / Engineering review

Status: pass with targeted follow-up.

Evidence reviewed:

- Production runtime remains converged on `ca514b5bf73ce1f0300f503a0bc63a1002745885`.
- Live catalog snapshot from the production API container reports:
  - 172 tables
  - 69 RLS-enabled / forced tables
  - 103 policyless tables
- The generated classification artifact
  `docs/dz23-transformation/RLS_TENANT_CLASSIFICATION_2026-09-06.md` captures
  the table-by-table snapshot and grants for `dz23_app`.
- The policyless high-signal target summary is captured in
  `audit/RLS_POLICYLESS_TARGETS_2026-09-06.md`.
- The follow-up adversarial review reconciled the policyless slice against
  live repository contracts and focused runtime tests; no tenant-escape or
  privilege-escalation defect was proven. `plans` and `plan_features` remain
  intentionally global, while the tenant/company/core ledgers are
  service-owned or trigger-coupled.
- The isolated restore drill on backup set `20260906T062302Z` was completed
  successfully in PostgreSQL 18, with counts matching the documented backup
  lineage and no production overwrite.
- The off-site backup verifier now matches the live six-artifact bundle and
  the shell security harness passes.

Review conclusion:

- The core architecture remains coherent: single platform, shared runtime,
  explicit evidence trail, isolated restore rehearsal, and no production data
  mutation during the audit.
- The next engineering focus is external-dependency closure and any future
  evidence-backed RLS/grants hardening wave, not a blind conversion of every
  policyless table into RLS.

## 2) Security / DevSecOps review

Status: pass with documented blockers.

Evidence reviewed:

- `npm run smoke:public:safe` passed 8/8.
- `npm run smoke:public` passed 25/25.
- `npm run smoke:version` confirmed the live API build and accepted the new
  docs-only ahead-of-runtime commit.
- `npm run smoke:tls` passed 3/3.
- `verify:browser` passed: four public pages hydrated, zero console errors,
  no capture-origin residue, valid structured data, and a real 404 page.
- `verify:responsivo` passed: nine widths × four pages, no horizontal overflow,
  no element transgressions, and no touch targets below 24px.
- `pwa:readiness` passed 8/8.
- `npm run security:secrets` passed with no versioned secrets detected.
- Coolify alternate login route is reachable at `https://painel-coolify.exemplo.invalid/login`.
- Host bindings still expose Coolify on `8000` and proxy management on `8080`;
  no blind firewall change was applied.
- The authenticated browser/API smoke contracts dry-run cleanly, but the real
  runs remain blocked by missing secure password files / envs.

Review conclusion:

- No secret exposure was introduced in this pass.
- The hardening work improved the backup contract and preserved fail-closed
  behavior for authenticated smoke paths.
- Remaining security work is now external-dependency closure and any future
  evidence-backed RLS/grants hardening wave, not a blanket conversion of the
  reviewed service-owned tables.

## 3) Product / QA / UX review

Status: pass for public surfaces; authenticated coverage blocked by missing operator credentials.

Evidence reviewed:

- Public marketing, app, API, CORS and billing surfaces passed the current
  smoke set.
- Safe public smoke confirmed:
  - `/api/health`
  - `/api/live`
  - `/api/ready`
  - `/api/version`
  - `/api/billing/plans`
  - safe signup validation
  - safe invitation validation
  - Woovi return-URL sanitization
- The public smoke verified the current user-facing contracts without mutating
  customer data.
- Public timing samples on the live surface were stable at roughly 0.08s for
  `/`, `/app`, `/api/health`, `/api/version`, and the professional checkout
  landing page in the current network path.
- The live billing catalog exposes Enterprise with `monthly=false` and
  `yearly=false`, which matches the fail-closed checkout behavior rather than a
  false active purchase path.
- The authenticated E2E wrappers support dry-run mode, but the real execution
  still requires secure password files / envs that are not provisioned in this
  session.

Review conclusion:

- Public UX and QA evidence is strong for the current production build.
- Authenticated coverage is contractually ready but operationally blocked by
  missing secure credentials.

## Remaining external blockers

1. Authenticated QA credentials / password files are not provisioned in this
   session:
   - `E2E_ADMIN_PASSWORD`
   - `E2E_TEST_PASSWORD`
   - `AUTH_SMOKE_EMAIL`
   - `AUTH_SMOKE_PASSWORD or AUTH_SMOKE_PASSWORD_FILE`
   - `AUTH_SMOKE_CHECKOUT_CONFIRM=professional-monthly`
2. Off-site backup activation still needs externally provisioned repository /
   credential material.
3. Management-port hardening should wait for a stable operator allowlist/VPN
   route before any firewall change.

## Current status

This is an evidence-backed interim review. It is not a final completion
statement. Continue the remaining adversarial review of policyless targets and
return to the blocked authenticated/off-site work only when the external
materials are provisioned.
# Revisão independente incremental — 2026-09-09

Escopo: `384a2da0..5365af26`, complementado pela inspeção do worktree que originou
`5f6e03cd`. Nenhuma auditoria alterou arquivos.

| Auditoria | Resultado | Achados determinantes | Estado após correção |
|---|---|---|---|
| Segurança | FAIL | lote com lease comum, efeito sem chave idempotente explícita, migration incompatível com lease legado, opções sem limites | lote passou a claim unitário; heartbeat/fencing e chave durável explícitos; migration normaliza legado; limites validados |
| Confiabilidade | FAIL | worker sem runtime, crash/reclaim infinito sem DLQ, ausência de PostgreSQL real | wiring scoped e orçamento de reclaim adicionados; PostgreSQL segue `BLOCKED_EXTERNAL` |
| Produto/release | FAIL | outbound ausente; Ondas 4–6 e gates/release incompletos | permanece bloqueador interno; release não autorizada |

Conclusão consolidada: **FAIL / NOT READY**. O worker inbound está endurecido, mas
`outbound_send` precisa de enqueue transacional, destinatário tenant-safe e dispatch
idempotente via `ChannelProvider`. Não houve push ou deploy. A prova PostgreSQL/RLS
exige as três URLs QA separadas e permanece `BLOCKED_EXTERNAL`; produção não é substituto.

## Reauditoria incremental da Onda 3 — 2026-09-09 09:56Z

Escopo: `6055e4ad..44d3ab29`.

| Lente | Resultado local | Evidência / limite |
|---|---|---|
| Arquitetura e concorrência | PASS local | enqueue de mensagem/audit/outbox é transacional; claim unitário, fencing, heartbeat, retry e DLQ preservados; corrida e falha parcial cobertas. PostgreSQL real segue bloqueado. |
| Segurança e isolamento | PASS local | resolução e correlação exigem tenant/company/canal; outbox não contém corpo/destinatário; logs não recebem conteúdo; delivery audita hashes. RLS real segue bloqueado. |
| Produto e release | PASS Onda 3 local / NOT READY global | provider controlado prova o fluxo sem contato real; Meta/Evolution/Resend QA não disponíveis; Ondas 4–6 ainda sem integração operacional proporcional. |

Findings corrigidos durante os gates: artefato OpenAPI desatualizado, inventário
de política da rota outbox defasado e teste de webhook dependente de DNS externo.
Os dois testes de código passaram isoladamente após correção. A suíte integral
executada antes dessas correções registrou 2707 PASS, 12 SKIP e 2 FAIL; a nova
execução integral ainda precisa ter seu resultado final capturado antes do gate
de release. Nenhum push ou deploy foi executado.

Conclusão atual: **ONDA 3 COMPLETE_LOCAL / RELEASE NOT READY**.

## Três auditorias finais das Ondas 3–6 — 2026-09-09 12:04Z

Escopo final: `44d3ab29..5e1bae74`. Nenhuma lente autoriza push ou deploy.

### 1. Arquitetura e confiabilidade — PASS_LOCAL

- Sofia Inbox deixou de ser protótipo: rota protegida valida conversa e escopo,
  consulta somente recursos da empresa, falha com contexto `unavailable` sem
  inventar dados e persiste decisão sanitizada no ledger canônico.
- Qualidade deriva volume, resposta, resolução, SLA, reabertura, transferência,
  canal e resolução Sofia/humana de conversas/eventos persistidos. CSAT/NPS usa
  replay idempotente e lookup exato tenant/company/conversation, sem janela finita.
- Onda 6 foi reconciliada com persistência de onboarding, pacotes de nicho,
  Marketplace e o contrato único de acesso a módulos. Downgrade bloqueia acesso
  sem apagar silenciosamente os registros.
- Evidência: frontend 204/204 arquivos e 828/828 testes; backend pós-fix 424
  arquivos PASS, 9 SKIP, 2744 testes PASS e 12 SKIP externos; build/typecheck/
  lint PASS; OpenAPI 565 paths; 191 migrations válidas.

### 2. Segurança e isolamento — PASS_LOCAL / EXTERNAL_PENDING

- Rotas novas usam permission policy e escopo tenant/company; busca da Sofia não
  recebe escopo do body; auditoria registra hash/classificação, não mensagem nem
  chave idempotente bruta; ação sensível continua apenas sugerida e exige humano.
- A auditoria npm encontrou `nodemailer@9.0.3` vulnerável; a causa foi removida em
  `b009bd71` com `10.0.1`. Audits finais frontend/backend: 0 vulnerabilidades.
- Secret scan, exemplos de ambiente, diff/show check e testes herméticos passaram.
  A falha inicial de build (`listen EPERM`) e cinco falhas CLI (`spawnSync npm
  EPERM`) foram reproduzidas fora do sandbox e encerradas verdes; não eram bugs.
- PostgreSQL/FORCE RLS real continua `BLOCKED_EXTERNAL` sem as três URLs QA.
  CodeRabbit está `not_authenticated`; a revisão automatizada não foi executada
  nem substituída por uma falsa atribuição manual.

### 3. Produto, QA e release — FAIL / NOT READY

- UI agora expõe classificação/urgência/sentimento, fallback, aprovação e resposta
  auditada; Inbox mostra resumo de qualidade sem fabricar CSAT/NPS ausente.
- Onda 6 passou 88 testes backend, 1 PostgreSQL SKIP externo, e 13 testes frontend
  de onboarding/Marketplace/entitlement. Isso comprova `COMPLETE_LOCAL`, não E2E real.
- Meta/Evolution/e-mail e demais providers continuam sem instâncias/destinos QA;
  nenhum contato, pagamento ou documento fiscal real foi acionado. Os cinco checks
  PWA locais passaram, mas os três públicos e smoke/TLS não foram renovados sem
  alvo QA autorizado.
- Rollback de código é o retorno reversível ao checkpoint `44d3ab29`; as Ondas
  4–5 não adicionaram migration. Nenhum push/deploy ocorreu, então não há rollback
  de runtime a executar nem smoke pós-deploy a alegar.

Conclusão consolidada: **ONDAS 3–6 COMPLETE_LOCAL / RELEASE NOT READY**.
Bloqueios restantes são externos e explícitos; o trabalho interno executável foi
encerrado com worktree verde, sem produção usada como substituto.

## Reauditoria final independente — retomada 2026-09-09 14:06Z

| Lente | Resultado | Evidência determinante |
|---|---|---|
| Arquitetura/confiabilidade | PASS | PostgreSQL QA vazio com roles separadas; 191 migrations; restore 188 tabelas; concorrência CAS/idempotência e cleanup privilegiado separado. Finding de unicidade nullable corrigido na origem. |
| Segurança/isolamento | PASS_LOCAL / EXTERNAL_BLOCKED | RLS/tenant escape passou em PostgreSQL real; runtime não ganhou `SUPERUSER/BYPASSRLS`; secret scan e audits 0 vulnerabilidades. Ledger de rotação obrigatório está ausente em 12 escopos. |
| Produto/release | FAIL / NOT READY | Meta e SMTP têm handshake, Evolution está open, porém não existe bundle de identidade QA e Evolution está com rota inativa. Nenhum outbound, pagamento ou emissão fiscal foi realizado. |

Decisão consolidada: **NÃO PROMOVER**. O push normal da branch pode preservar o
trabalho revisado, mas deploy/migrations de produção ficam bloqueados até
`SECRET_ROTATION_ATTESTATIONS` e `QA_RELEASE_IDENTITY_JSON` passarem pelos gates.
