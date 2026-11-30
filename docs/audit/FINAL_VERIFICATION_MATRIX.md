# Matriz final de verificação — ecossistema DZ23

Data da verificação: 2026-11-23  
Branch local auditada: `codex/ecosystem-audit-20261122`  
Status de promoção: **NOT PROMOTABLE**

Esta matriz distingue evidência local reproduzível de gates que dependem de publicação, infraestrutura ou serviços externos. Nenhum item marcado como bloqueado deve ser tratado como aprovado por inferência.

| Requisito | Evidência atual | Status |
| --- | --- | --- |
| Core backend compila | `fnm exec --using v22.23.2 -- npm run build` | PASS |
| Core frontend compila | `npm run build`; Vite, prerender, PWA e `core-auth-artifact-smoke` | PASS |
| Core frontend typecheck | `npm run typecheck` / `tsgo --noEmit` | PASS |
| Admin Master MFA | `AdminMasterMfaGate.test.tsx`: 3/3; alterações preexistentes preservadas | PASS |
| Backend Core isolado | 454/454 arquivos; 2.982/2.982 testes em 46 lotes; lote de rotas repetido em Node 22 | PASS |
| Suíte backend global | `npm test -- --reporter=dot` em Node 22 sem resumo após mais de 12 minutos | INCONCLUSIVO |
| Segurança de segredos rastreados | Um único literal sintético de teste; nenhum segredo de produção documentado | PASS COM ESCOPO |
| Stripe principal em produção | POST sem assinatura retorna `400 STRIPE_SIGNATURE_MISSING` | PASS PARCIAL |
| Stripe Connect em produção | POST sem assinatura retorna `404 ROUTE_NOT_FOUND`; código local contém a rota | BLOCKED — DEPLOY |
| Sofia/WhatsApp | Contratos locais aprovados; resposta real texto/áudio em produção não comprovada | EXTERNO PENDENTE |
| Google OAuth/Calendar | Contratos locais presentes; callback/sincronização de produção não comprovados | EXTERNO PENDENTE |
| Supabase São Paulo | Runbook entregue; projeto/migração não executados | BLOCKED — OPERAÇÃO |
| Coolify/Evolution | `dz23-api-production` Degraded; configuração pendente; fonte aponta para branch antiga; deployment cancelado | BLOCKED — INFRA |
| Branch auditada no remoto | `git ls-remote` não encontrou branch/SHA auditados | BLOCKED — PUBLICAÇÃO |
| Deploy/rollback documentados | Runbook de deploy, rollback e migração regional presentes | PASS — DOCUMENTAÇÃO |

## Alterações preservadas

O worktree do Core mantém fora dos commits as alterações preexistentes:

- `src/components/platform-admin/AdminMasterMfaGate.tsx`
- `src/components/platform-admin/AdminMasterMfaGate.test.tsx`
- `inventory.json` (removido na F0-D9b; o inventário vive em `docs/audit/core-inventory.json`)

Não houve push, PR, merge, deploy, redeploy, migração de banco ou alteração no Coolify.

## Próxima sequência autorizável

1. Revisar esta matriz e os commits locais.
2. Publicar uma branch/PR aprovada no Git remoto.
3. Fazer CI remoto passar com runner funcional.
4. Apontar o Coolify para o SHA aprovado, salvar a configuração revisada e fazer deploy controlado.
5. Repetir os probes públicos, Stripe Connect, login/MFA, RLS, Sofia, Google Calendar, PWA e rollback smoke.

Até a conclusão dessa sequência, o status correto permanece `NOT PROMOTABLE`.
