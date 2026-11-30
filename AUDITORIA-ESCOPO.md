# Auditoria de escopo dos itens concluídos

Data: 2026-07-26  
Branch: `campanha/onda-3`  
Base: `campanha/onda-2` (`6cab27b`)

Critério: `COMPLETO` exige que todo o resultado prometido pelo próprio item
esteja implementado e verificável. Fundação menor, UI sem ingestão ou executor
deliberadamente sem a capacidade pedida é `PARCIAL`. Entrega sem relação com o
pedido seria `DIVERGENTE`.

## Resultado executivo

- `25 COMPLETO`
- `3 PARCIAL`
- `0 DIVERGENTE`

Os parciais foram reabertos em `BACKLOG.md`: o agrupador de contratos em API
mode, a ingestão operacional de métricas de Observabilidade e o F5 completo.

## Auditoria item a item

| Item anteriormente marcado como concluído | Classificação | Evidência e confronto com o escopo |
|---|---|---|
| F0-00 — inventário de comercialização | COMPLETO | O pedido era inventariar, não executar uma compra. O inventário cobre planos, cadastro, checkout, webhook e provisionamento em `F0-INVENTARIO.md:9-143`; a prova financeira está separada em `PENDENCIAS-PRADO.md:6-19`. |
| Corrigir a suíte frontend integral | COMPLETO | A causa e o critério estão no próprio `BACKLOG.md:22-35`; a suíte atual executa todos os arquivos e o contrato corrigido permanece em `src/components/integrations/SelfServiceIntegrationPanel.test.tsx:40-105`. |
| Remover conexões simuladas de WhatsApp | COMPLETO | Conexão e estado vêm do serviço backend em `backend/api/src/whatsapp/evolution-tenant-instance.service.ts:18-124`; a UI consulta o contrato real em `src/services/whatsapp-runtime-api-client.ts:1-31`. Não há `simulateConnect`, `mockConnect` ou `fakeConnect` em `src/pages`. |
| F1 — fundação de identidade externa | COMPLETO | Grants e sessões persistem somente hashes em `backend/api/src/external-identity/external-identity.schema.ts:25-57`; resgate de uso único e revogação transacional estão em `backend/api/src/external-identity/drizzle-external-identity.repository.ts:36-111`. A superfície pública está corretamente estacionada em `PENDENCIAS-PRADO.md:55-68`. |
| Saúde real do Admin Master | COMPLETO | A coleta protegida está em `backend/api/src/routes/platform/platform.handlers.ts:223-234` e `:744-777`; indisponibilidade de containers é explícita na UI em `src/pages/admin-master/pages.tsx:858-859`, conforme permitido pelo critério original. |
| F2 — teste real de webhook Developer | COMPLETO | HTTPS, timeout e falha explícita estão em `backend/api/src/developer/developer-webhook.delivery.ts:19-75`; o teste de segurança/SSRF permanece em `backend/tests/developer-webhook-delivery.test.ts:1-190`. |
| F2 — incidentes observáveis por empresa | COMPLETO | Operações scoped e auditoria estão em `backend/api/src/observability/observability.service.ts:1-127`; isolamento A/B está em `backend/tests/observability-incidents.test.ts:1-130`. |
| F2 — Developer API key ligada ao tenant/company/canal | COMPLETO | Autenticação, expiração, permissão e negações auditadas estão em `backend/api/src/developer/developer-api-key.service.ts:35-109`; regressão A→B está em `backend/tests/public-sofia-channels.test.ts:730-812`. |
| F2 — diagnóstico de egress sem credenciais | COMPLETO | Sondas DNS/TLS sem segredo estão em `backend/api/src/routes/platform/provider-egress.health.ts:47-119`; resposta sanitizada é exibida em `src/pages/admin-master/pages.tsx:867-891`. |
| F2 — inventário cross-tenant Evolution | COMPLETO | Combinação de claims e instâncias do provider está em `backend/api/src/whatsapp/evolution-tenant-instance.service.ts:75-109`; RBAC da rota está em `backend/api/src/routes/platform/platform.handlers.ts:105-124`; prova de órfã `connecting` está em `backend/tests/evolution-tenant-instance.service.test.ts:96-125`. |
| Continuidade e naturalidade da Sofia | COMPLETO | Histórico limitado e ordenado está em `backend/api/src/ai/sofia/enterprise/sofia-enterprise.service.ts:1-190`; o teste multturno está em `backend/tests/sofia-enterprise.test.ts:730-820`. |
| Concluir contratos bloqueados em API mode | PARCIAL | O item afirma não haver ação técnica local restante em `BACKLOG.md:228-231`, mas F5 proíbe ferramentas em `backend/api/src/agent-executions/agent-execution.service.ts:104-111` e Observabilidade mantém métricas sem ingestão em `src/pages/MonitoringPage.tsx:121-124`. O agrupador foi reaberto até esses dois contratos terminarem. |
| F3 — assets tenant-safe | COMPLETO | Reserva/conclusão/download/exclusão scoped estão em `backend/api/src/assets/asset.service.ts:8-46`; A/B e auditoria são provados em `backend/tests/tenant-assets.test.ts:27-55`; migration e down existem em `backend/api/src/database/migration/scripts/20260725170000_tenant_assets.sql:1-39` e `backend/api/src/database/migration/down/20260725170000_tenant_assets.down.sql:1-4`. |
| F3 — White Label sobre assets | COMPLETO | Upload e persistência backend estão em `src/pages/WhiteLabelPage.tsx:42-74`; branding e auditoria usam a mesma transação em `backend/api/src/branding/drizzle-branding.repository.ts:6`; trigger A/B está em `backend/api/src/database/migration/scripts/20260725180000_tenant_branding.sql:16-29`. |
| F3 — onboarding autenticado e atômico | COMPLETO | Escopo deriva da membership e exige permissão em `backend/api/src/routes/onboarding/onboarding.handlers.ts:82-143`; a escrita é transacional em `backend/api/src/operational-onboarding/operational-onboarding.repository.ts:14-80`; idempotência e A/B estão em `backend/tests/operational-onboarding-routes.test.ts:63-181`. |
| F4 — fundação documental | COMPLETO | Ciclo scoped e compartilhamento hash-only estão em `backend/api/src/documents/document.service.ts:1-168`; isolamento e compartilhamento são exercitados em `backend/tests/document-storage-contract.test.ts:87-143`. |
| F4 — núcleo DZ23 Sign | COMPLETO | Envelopes, participantes, ativação, assinatura, recusa e pacote de evidências estão em `backend/api/src/signing/signing.service.ts:39-159`; persistência atômica de evidência/auditoria está em `backend/api/src/signing/drizzle-signing.repository.ts:16-30`; A/B está em `backend/tests/signing-routes.test.ts:50-79`. |
| Observabilidade operacional | PARCIAL | Incidentes e cadastro de providers estão implementados, mas a própria UI declara que métricas de serviços, filas e jobs aguardam backend em `src/pages/MonitoringPage.tsx:121-124` e `:163-174`; filas e jobs ainda vêm do store local em `src/pages/MonitoringPage.tsx:44-45`. Falta ingestão/persistência/query tenant-safe e testes A/B. |
| F5 — execução por agente Sofia | PARCIAL | Há execução tenant-safe e auditoria hash-only em `backend/api/src/agent-executions/agent-execution.service.ts:22-99`, mas o prompt proíbe ferramentas e efeitos em `:104-111`. Faltam registry default-deny, aprovação derivada, fila, idempotência, limites, kill switch, recuperação e UI operacional. |
| Developer/API controls acionáveis | COMPLETO | API keys e auditoria estão em `backend/api/src/developer/developer-api-key.service.ts:35-109`; dispatch, retry e auditoria estão em `backend/api/src/plugins/public-developer.ts:396-424`; UI usa esses contratos em `src/services/developer.service.ts:65-341`. |
| Substituir Meta local/dev | COMPLETO | Credencial server-side, validação e envelope cifrado estão em `backend/api/src/integration-connections/integration-connection.service.ts:1-220`; webhook Meta scoped e HMAC estão em `backend/api/src/routes/webhooks/meta-whatsapp.handlers.ts:20-93`. A prova com chave real permanece corretamente externa. |
| Alinhar documentação ao npm | COMPLETO | Scripts oficiais usam npm em `README.md:27-55` e `package.json:6-47`; não existe lockfile pnpm/bun versionado. |
| Diagnosticar suíte backend integral | COMPLETO | O runner serial está em `backend/package.json:34`; a execução mais recente aprovou `154` arquivos e `1390/1390`, registrada em `BACKLOG.md:202-207`. |
| Impedir fallback SPA em `/api` | COMPLETO | Regras exatas e prefixadas retornam 404 em `nginx.conf:22-29`; o smoke sensível está em `scripts/nginx-api-fallback-smoke.mjs:1-65`. |
| Rejeitar sucesso não JSON | COMPLETO | O cliente exige JSON/`+json` em `src/lib/api.ts:140-173` e aplica a guarda em `:386-390`; regressão `200 text/html` está em `src/lib/api.test.ts:29-48`. |
| Esclarecer testes Sofia “skipped” | COMPLETO | O arquivo executa 18 testes; `status: 'skipped'` é estado de entrega em `backend/tests/public-sofia-channels.test.ts:133`, `:292`, `:340`, `:548`, `:622`, `:673` e `:709`, sem `.skip`/`.todo`. |
| DZ23 Trace nativo | COMPLETO | Domínio provider-neutral está em `backend/api/src/tracking/tracking.service.ts:1-240`; anti-replay e deduplicação estão em `backend/api/src/tracking/tracking-webhook.security.ts:1-44` e `backend/api/src/tracking/tracking-webhook.processor.ts:1-80`; comando físico termina em `approved_not_dispatched` em `backend/api/src/tracking/tracking.service.ts:172-196`. Credencial externa e política física estão estacionadas em `PENDENCIAS-PRADO.md:121-149`. |
| Catálogo futuro sem promessa operacional | COMPLETO | Disponibilidade operacional/gerenciada está declarada em `src/services/integrations.service.ts:50-289`; o default `catalog` e o bloqueio estão em `src/components/integrations/IntegrationCard.tsx:35-84`, cobertos por `src/components/integrations/IntegrationCard.test.tsx:50-65`. |

## Fila reaberta

1. F5 completo — prioridade desta campanha.
2. Observabilidade: ingestão real de métricas de serviços, filas e jobs.
3. Revalidar o agrupador “contratos em API mode” somente após 1 e 2.

Nenhum item foi classificado como divergente: os falsos positivos entregaram
fundação relacionada, porém menor que o texto prometido.
