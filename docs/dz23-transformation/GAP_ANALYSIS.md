# Gap analysis

| Capability | Existing | Target | Gap | Action |
|---|---|---|---|---|
| Core | domínios comuns + JSONB | núcleo canônico | fontes mistas | mapear ownership e extrair contratos |
| Multitenancy | tenant scope/RLS/testes | isolamento total | caches/filas/storage precisam reauditoria | gate adversarial contínuo |
| RBAC | políticas backend | RBAC+ABAC uniforme | permissões genéricas e duplicadas | catálogo/policy única |
| Company | entidade real | master data | settings dispersos | consolidar contrato |
| Units | núcleo canônico inicial | escopo transversal | módulos ainda não propagam `businessUnitId` | migrar contratos por jornada sem quebrar dados legados |
| CRM | real | lead-to-cash | integração incompleta | testes de jornada |
| Inbox | real | omnichannel | conexão/health heterogêneos | lifecycle comum |
| Sales | parcial | quote/order | modelos genéricos | domínio explícito |
| Finance | real | ledger integrado | jornada não certificada | order/service-to-cash |
| Purchases | parcial | procure-to-pay | jornada incompleta | implementar por etapas |
| POS | real | order-to-cash | integração completa não provada | E2E financeiro/estoque |
| Projects | parcial | projeto/tarefa | domínio raso | contratos e eventos |
| Field Service | parcial | service-to-cash | tracking/OS separados | orquestrar jornada |
| HR | parcial | pessoas/equipes/performance | escopo incompleto | consolidar master data |
| Adaptive Onboarding | parcial | plano revisável/retomável | provisiona direto | Recommendation Engine |
| Industry Packs | production-proven | manifests SemVer + overlay | concluído | manter persistência e compatibilidade |
| Sofia | production-proven | cérebro transversal | closeout final apenas | manter auditoria, approvals e smoke de leitura |
| Billing | real | direito separado de instalação | provar todas as transições | contratos e reconciliação |
| Integrations | parcial | health verificável uniforme | implementações heterogêneas | contrato de connection |

## Backlog executável prioritário

O núcleo de Business Units, Route Policy e as jornadas canônicas já está
produzido nos namespaces de maior prioridade. Não restam itens P0/P1
produtivos no backlog; o trabalho remanescente é de auditoria final e
closeout:

1. Reconciliar o closeout final, consolidar evidências e travar o ledger contra
   reentrada de checkpoints já concluídos.
