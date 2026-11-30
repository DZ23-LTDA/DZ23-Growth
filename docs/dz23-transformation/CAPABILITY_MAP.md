# Mapa inicial de capacidades

Classificação: `REAL`, `PARTIAL`, `DUPLICATED`, `LEGACY`, `BROKEN`,
`PLACEHOLDER`, `UNUSED`, `SHOULD_CONSOLIDATE`, `SHOULD_REMOVE`.

| Capability | Estado baseline | Evidência principal |
|---|---|---|
| Identity/Auth | REAL | `backend/api/src/auth`, `external-identity`, sessões e passkeys |
| Tenant/Company/Membership | REAL | `tenant`, `membership`, `companies`; escopo transacional |
| RBAC/ABAC | PARTIAL | políticas backend reais; decisão anterior aberta sobre permissões genéricas |
| Units | PLACEHOLDER | não foi encontrado modelo backend de BusinessUnit/unitId |
| CRM/Contacts/Inbox | REAL | rotas, UI e serviços existentes |
| Sales/Quotes/Orders | PARTIAL | registros genéricos e fluxos existem, jornada integrada não certificada |
| Catalog/Inventory/Purchases | PARTIAL | catálogo e estoque reais; contratos canônicos ainda misturados com `workspace_records` |
| Finance/Payments/Billing | REAL | domínios e gates reais; separação conceitual precisa ser revalidada |
| Fiscal/Accounting | PARTIAL | conectores e recursos existem; operação depende de configuração externa |
| POS/Scheduling | REAL | domínios, rotas e testes existentes |
| Projects/Field Service/Delivery | PARTIAL | tarefas, OS e tracking existem; jornadas não certificadas em conjunto |
| HR | PARTIAL | recursos de RH/ponto existem, sem domínio organizacional completo provado |
| Adaptive Onboarding | PARTIAL | backend transacional e idempotente, mas questionário pouco ramificado e sem revisão de plano |
| Industry Packs | SHOULD_CONSOLIDATE | manifesto central existe, junto de módulos/tabelas/stores `seg-*` |
| Sofia | REAL | tenant-aware, RAG, tools, matriz de governança, BU-aware realtime e smoke produtivo 401/200 |
| Integrations | PARTIAL | estados e validações existem, sem contrato único para todas as integrações |
| Navigation/Dashboard | PARTIAL | filtragem por módulos existe; composição por papel/unidade/contexto não está provada |

## Riscos estruturais confirmados

- `coreWorkspaceModuleIds` contorna instalação para dez capabilities, inclusive
  CRM, Financeiro, WhatsApp, Automações e Sofia.
- O registry de route policies não é enforcement global; handlers aplicam
  autenticação/permissão individualmente, um desenho fail-open por omissão.
- Permissões `workspace:data:read/write` são amplas e papéis operacionais podem
  alcançar domínios além do least privilege desejado.
- `workspace_records` agrega 88 tipos JSONB; é útil como extensão, mas não pode
  continuar fonte canônica indiscriminada de todas as jornadas.
- Contacts coexistem com patient/client/member/borrower específicos; Product
  coexiste com restaurant-menu; orders/quotes estão fragmentados.
