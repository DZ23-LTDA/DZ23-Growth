# Release candidate DZ23 — 2026-11-23

> Documento histórico; o produto atual não inclui voz na Sofia (STT/TTS) nem Barber/Beleza (ver `PLANO-MESTRE.md`).

Status: `NOT PROMOTABLE` — pacote local auditado, ainda sem autorização/PR/deploy.

Este documento registra o estado verificável dos três repositórios e as condições que precisam ser satisfeitas antes de promoção. Ele não autoriza push, merge, migration, alteração no Coolify ou exclusão de Supabase.

Para a visão requisito-a-requisito, consulte também [`FINAL_VERIFICATION_MATRIX.md`](../audit/FINAL_VERIFICATION_MATRIX.md).

## SHAs auditados

| Produto | Branch local | HEAD auditado | Relação observada com `origin/main` | Estado de trabalho |
|---|---|---|---:|---|
| Core + Admin Master | `codex/ecosystem-audit-20261122` | `23d22bc` (documentação final; código/configuração em `20391dc`) | 98 commits totais à frente, 0 atrás | alterações preexistentes MFA/inventory preservadas |

As contagens foram obtidas localmente com `git rev-list --left-right --count HEAD...origin/main`. A relação remota precisa ser revalidada após qualquer `git fetch` e antes de abrir PR.

## Gates locais aprovados

- Core frontend: typecheck e testes direcionados de billing/checkout/landing aprovados; suíte Core anterior registrou 216 arquivos e 900 testes aprovados antes das últimas alterações documentais.
- Core backend: typecheck aprovado; testes focados de billing registraram 76/76; inventário isolado de 454 arquivos coberto em 46 lotes, com 454 arquivos/2.982 testes aprovados após repetir o lote de rotas em Node 22. A suíte ampla executada com o comando correto em Node 22 permaneceu sem resumo por mais de 12 minutos e foi encerrada controladamente; permanece inconclusiva.
- `git diff --check`: aprovado nos repositórios alterados.
- Admin Master: teste direcionado de `AdminMasterMfaGate.test.tsx` passou com 3/3 testes; as alterações preexistentes do gate permanecem preservadas e fora do commit.
- Core frontend: `npm run typecheck` (`tsgo --noEmit`) passou novamente; `git diff --check` permanece limpo.
- Builds finais do Core: frontend `npm run build` passou com contratos de prerender/Admin Master, PWA e smoke do artefato de autenticação; backend `npm run build` passou em Node 22.

Avisos de configuração de Vite/Node e o teste de integração `platform-auth-admin` bloqueado por backend local indisponível não devem ser promovidos como aprovação de runtime externo.

## Pré-condições de promoção

1. Criar PR do Core e revisar todos os commits à frente de `origin/main`. A branch local auditada não existe no remoto e não deve ser usada pelo Coolify antes de publicação revisada.
2. Obter CI executável com runner provisionado. As falhas anteriores foram de provisionamento, sem jobs/steps executados.
3. Corrigir a fonte do Coolify para um SHA/branch de release aprovado; a configuração observada aponta para `release/core-reconcile-20261018` e possui alterações não salvas.
4. Criar/configurar os novos Price IDs Stripe dos quatro planos nos três ciclos; o checkout deve bloquear enquanto o `unit_amount` remoto divergir.
5. Promover primeiro em homologação e confirmar `/api/version`, health, login, RLS, webhooks, Sofia, Google OAuth/Calendar e PWA.
6. Criar o projeto Supabase São Paulo, migrar/testar dados e manter Ohio preservado como rollback; seguir `SUPABASE_REGION_MIGRATION_RUNBOOK.md`.
7. Resolver o estado `Degraded`/configuração pendente do Coolify sem salvar rascunhos não revisados.
8. Registrar backup restaurável, imagem anterior e janela de observação antes de migration/deploy.

## Smoke tests pós-promoção

```text
GET /api/health       -> 200, no-store
GET /api/live         -> 200
GET /api/ready        -> 200 e dependências coerentes
GET /api/version      -> SHA do release candidato
GET /api/billing/plans -> sixMonth somente com Price ID real
POST /api/webhooks/stripe/connect sem assinatura -> rejeição segura, nunca 404 após promoção
login owner + MFA    -> sucesso
conta comum          -> 403 no Admin Master
cross-tenant         -> negado
Sofia texto/áudio    -> evidência de transporte e resposta
Google Calendar      -> OAuth e sincronização de teste
PWA                  -> manifest, service worker e atualização
```

## Rollback

- Aplicação: retornar cada serviço ao SHA/imagem imediatamente anterior, individualmente quando necessário.
- Banco: não executar down migration da coluna semestral durante rollback de aplicação; a alteração é aditiva.
- Supabase: restaurar variáveis do projeto Ohio e redeployar sem apagar o projeto São Paulo.
- Stripe: suspender novos Price IDs/destinos, preservar eventos e evidências; não apagar produtos ou webhooks durante investigação.
- Coolify: preservar a configuração anterior e validar health/readiness após o retorno.

## Não conformidades abertas

- Não houve deploy desta auditoria; produção pública ainda pode estar em SHA antigo.
- Endpoint Stripe Connect localmente corrigido, mas produção anteriormente retornou 404.
- Handlers de negócio Connect, ledger/repasse/disputa ainda precisam de aceite funcional.
- Projeto São Paulo não criado e organização Supabase com alerta de cota.
- Quatro projetos da organização `DZ23 ENTERPRISE` ainda não inventariados.
- Segredos do Coolify precisam permanecer em mecanismo auditável e ser rotacionados conforme o runbook, sem copiar valores para chat/documentação.
