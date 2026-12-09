# Services & Hooks — Padrão Definitivo

> **Regra de ouro:** páginas e componentes de tela **não** acessam Zustand
> stores diretamente. Eles consomem **services** ou **hooks oficiais**.

---

## Arquitetura

```
pages/ ──► services/hooks/* ──► services/*.service ──► providers (REST API)
                                                            │
                                                            ▼
                                                       backend DZ23
                                                            │
                                                            ▼
                                                       PostgreSQL/Redis/Storage
```

- **Stores Zustand**: estado local de UI ou cache operacional. Não importar de
  `@/stores/*` em páginas/componentes quando houver service/hook oficial.
- **localStorage**: detalhe interno de sessão/estado local permitido. Páginas
  nunca leem/gravam diretamente.
- **Services**: interface estável (`ICrudService<T>`) sobre qualquer
  provider.
- **Hooks (TanStack Query)**: cache, dedupe, invalidação, tenant scoping.

---

## Como consumir nas páginas

```tsx
import { useContacts, useDeleteContact } from "@/services/hooks/useContacts";

function ContactsPage() {
  const { data: clients = [] } = useContacts();
  const remove = useDeleteContact();

  return (
    <button onClick={() => remove.mutate(id)}>Excluir</button>
  );
}
```

Hooks disponíveis (barrel em `src/services/hooks/index.ts`):

| Entidade        | List               | Mutations (factory)            |
| --------------- | ------------------ | ------------------------------ |
| Contacts        | `useContacts`      | `useCreateContact` / `useUpdateContact` / `useDeleteContact` |
| Products        | `useProducts`      | `useCreateProduct` / `useUpdateProduct` / `useDeleteProduct` |
| Tasks           | `useTasks`         | `useCreateTask` / `useUpdateTask` / `useDeleteTask` |
| Deals (CRM)     | `useDeals`         | via `useDealsHooks.*` (kanban store p/ DnD) |
| Finance         | `useFinance`       | leitura resumida das parcelas (`/api/finance/titles`); escrita nas telas de `src/features/finance` |
| Inventory       | `useInventory`     | `useInventoryHooks.*`          |
| Calendar        | `useCalendar`      | `useCalendarHooks.*`           |
| Modules         | `useModules`       | catálogo read-only             |
| Automations     | `useAutomations`   | `useAutomationsHooks.*`        |
| Campaigns       | `useCampaigns`     | `useCampaignsHooks.*`          |
| Documents       | `useDocuments`     | `useDocumentsHooks.*`          |
| Contracts       | `useContracts`     | `useContractsHooks.*`          |
| Agents          | `useAgents`        | `useAgentsHooks.*`             |
| Knowledge Base  | `useKnowledgeBase` | `useKnowledgeHooks.*`          |
| Purchases       | `usePurchases`     | `usePurchasesHooks.*`          |
| WhatsApp        | `useWhatsapp`      | `useWhatsappHooks.*`           |

---

## Regras dos hooks

1. **Tenant scoping obrigatório.** Toda `queryKey` inclui
   `tenant.company.id` via `queryKeys.{entity}(tenantId)`.
2. **Invalidate em mutations.** Todo `onSuccess` chama
   `qc.invalidateQueries({ queryKey: queryKeys.{entity}(tenantId) })`.
3. **Sem acesso a localStorage.** Persistência é responsabilidade do
   provider.
4. **Sem acesso direto a stores.** Stores só aparecem dentro de
   integrações locais que ainda não tenham contrato REST oficial.
5. **Trocar tenant limpa o cache.** `TenantContext.switchTenant` chama
   `queryClient.clear()` — isso garante isolamento entre empresas.

---

## Adicionar uma nova entidade

1. Criar ou reutilizar contrato REST oficial no backend/API.
2. Mapear em `RestProvider`.
3. Adicionar `queryKeys.xxx` em `src/services/queryKeys.ts`.
4. Adicionar entrada em `src/services/hooks/index.ts`:

   ```ts
   export const useXxxHooks = createEntityHooks(xxxService, queryKeys.xxx);
   export const useXxx = useXxxHooks.useList;
   ```

5. Usar nas páginas. **Nunca** importar o store.

---

## Migração para API oficial

`VITE_API_MODE=api` é o modo oficial em produção. O `RestProvider`
executa queries reais, e falhas de contrato devem aparecer de forma visível
em vez de serem mascaradas por fixtures locais.
