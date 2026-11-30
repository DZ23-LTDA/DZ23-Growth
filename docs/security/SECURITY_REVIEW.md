# Revisão de segurança — baseline

**Estado:** `PARTIAL`  
**Atualizado:** 2026-11-22

## Controles confirmados

| Controle | Evidência | Resultado |
| --- | --- | --- |
| API administrativa anônima | `GET /api/platform/{overview,aggregate,tenants,billing,settings}` em produção | 401 para todos os endpoints testados |
| UI de usuário comum | Login controlado em `adm.dz23.com.br/auth/login` | UI não exibiu dados e mostrou acesso restrito |
| Papel de plataforma | `platform-aggregate.handlers.ts` exige `platform:read` e `platform_owner` | Coberto por testes de rota |
| MFA administrativa no backend | `requirePlatformRead` e `requirePlatformOwner` exigem WebAuthn recente | 403 `AUTH_STEP_UP_REQUIRED` para owner autenticado só com senha; 28 testes direcionados aprovados localmente |
| Claim reforçada | `default-auth-context.provider.ts` rejeita `platform_owner` sem `isPlatformActor` | Implementado e coberto na suíte do backend |
| Billing/telemetria desconhecidos | commits `f4c0e3a`, `f65d9f5` | UI não apresenta zeros ou 100% fabricados como dados reais |

## Achados abertos

| ID | Severidade | Estado | Ação |
| --- | --- | --- | --- |
| SEC-001 | Alta | Parcial | O backend passou a exigir WebAuthn recente para todas as rotas `/api/platform/*`, incluindo a agregação multi-produto. Falta provisionar owner de homologação com passkey e comprovar o fluxo E2E; não há evidência de owner com MFA em produção nesta iteração. |
| SEC-002 | Alta | Parcial | A consulta indevida ao banco comum foi removida; implementar e testar adapters de serviço dos verticais. |
| SEC-003 | Alta | Bloqueado externamente | Recuperar execução de GitHub Actions que falha antes de publicar steps. |
| SEC-004 | Média | Aberto | Resolver a divergência de host key SSH por fingerprint confirmada, sem ignorar validação. |
| SEC-005 | Média | Aberto | Rodar integração PostgreSQL/RLS e testes E2E autenticados em ambiente controlado. |
| SEC-006 | Alta | Bloqueado externamente | Organização Supabase excedeu a cota do ciclo anterior e o painel prevê restrição em 01/12/2026. Regularizar cota/plano ou reduzir uso de forma autorizada antes de depender de homologação, login ou dados. |

## Limites da revisão

Não foram feitos pentest intrusivo, alteração de RLS, leitura de conversas, envio de WhatsApp, escrita financeira, migration de produção ou deploy. Esses itens continuam pendentes de ambiente de homologação e autorização apropriada.
