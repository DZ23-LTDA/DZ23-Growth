/**
 * Entity hooks barrel. Pages MUST import from here (or sibling files) and
 * MUST NOT touch Zustand stores directly. Each hook is tenant-scoped and
 * wired through the official REST API DataProvider.
 *
 * Naming follows the canonical {useList, useCreate, useUpdate, useRemove}
 * quartet so pages have a predictable surface area.
 */

import { createEntityHooks } from "./createEntityHooks";
import { queryKeys } from "@/services/queryKeys";
import {
  tasksService,
  financeService,
  inventoryService,
  calendarService,
  modulesService,
  whatsappService,
  automationService,
  documentsService,
  contractsService,
  agentsService,
  knowledgeService,
  purchasesService,
  crmService,
  companiesService,
  usersService,
} from "@/services";

export const useTasksHooks = createEntityHooks(tasksService, queryKeys.tasks, { domain: "tasks" });
export const useFinanceHooks = createEntityHooks(financeService, queryKeys.finance, { domain: "finance" });
export const useInventoryHooks = createEntityHooks(inventoryService, queryKeys.inventory, { domain: "inventory" });
export const useCalendarHooks = createEntityHooks(calendarService, queryKeys.calendar, { domain: "calendar" });
export const useModulesHooks = createEntityHooks(modulesService, queryKeys.modules, { domain: "modules" });
export const useWhatsappHooks = createEntityHooks(whatsappService, queryKeys.whatsapp, { domain: "whatsapp" });
export const useAutomationsHooks = createEntityHooks(automationService, queryKeys.automations, { domain: "automations" });
export const useDocumentsHooks = createEntityHooks(documentsService, queryKeys.documents, { domain: "documents" });
export const useContractsHooks = createEntityHooks(contractsService, queryKeys.contracts, { domain: "contracts" });
export const useAgentsHooks = createEntityHooks(agentsService, queryKeys.agents, { domain: "agents" });
export const useKnowledgeHooks = createEntityHooks(knowledgeService, queryKeys.knowledge, { domain: "knowledge" });
export const usePurchasesHooks = createEntityHooks(purchasesService, queryKeys.purchases, { domain: "purchases" });
export const useDealsHooks = createEntityHooks(crmService, queryKeys.crm, { domain: "crm" });
export const useCompaniesHooks = createEntityHooks(companiesService, queryKeys.companies, { domain: "companies" });
export const useUsersHooks = createEntityHooks(usersService, queryKeys.users, { domain: "users" });

// Per-entity named re-exports for ergonomic call-sites:
// `const { data } = useTasks();` instead of `useTasksHooks.useList()`.
export const useTasks = useTasksHooks.useList;
export const useCreateTask = useTasksHooks.useCreate;
export const useUpdateTask = useTasksHooks.useUpdate;
export const useDeleteTask = useTasksHooks.useRemove;
export { useTaskBulkActions } from "./useTaskBulkActions";

export const useFinance = useFinanceHooks.useList;
export const useInventory = useInventoryHooks.useList;
export const useCalendar = useCalendarHooks.useList;
export const useModules = useModulesHooks.useList;
export const useWhatsapp = useWhatsappHooks.useList;
export const useAutomations = useAutomationsHooks.useList;
export const useDocuments = useDocumentsHooks.useList;
export const useContracts = useContractsHooks.useList;
export const useAgents = useAgentsHooks.useList;
export const useKnowledgeBase = useKnowledgeHooks.useList;
export const usePurchases = usePurchasesHooks.useList;
export const useDeals = useDealsHooks.useList;
export const useCompanies = useCompaniesHooks.useList;
export const useUsers = useUsersHooks.useList;
