/**
 * Finance service: invoices CRUD + specialized status/charge ops.
 * Pages MUST NOT import useFinanceStore directly.
 */
import {
  useFinanceStore,
  type Invoice,
  type InvoiceDirection,
  type InvoiceStatus,
} from "@/stores/financeStore";
import { DataProvider } from "@/services/providers";
import { runtime } from "@/config/runtime";
import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";

const finance = () => useFinanceStore.getState();
const invoices = DataProvider.finance;

const now = () => new Date().toISOString();
type FinanceCatalogEntry = { id: string; name: string };
type FinanceCatalogEnvelope<T> = { data: T };
type FinanceCatalogList = { items: FinanceCatalogEntry[]; total: number; page: number; pageSize: number };

async function listCatalog(resource: "finance-categories" | "finance-cost-centers"): Promise<FinanceCatalogEntry[]> {
  const entries: FinanceCatalogEntry[] = [];
  let page = 1;
  while (page <= 100) {
    const result = (await api.get<FinanceCatalogEnvelope<FinanceCatalogList>>(`/api/${resource}?page=${page}&pageSize=100`, { retry: false, skipGlobalErrorHandler: true })).data;
    entries.push(...result.items);
    if (entries.length >= result.total || result.items.length === 0) return entries;
    page += 1;
  }
  throw new Error("FINANCE_CATALOG_LIST_LIMIT_EXCEEDED");
}

async function addCatalog(resource: "finance-categories" | "finance-cost-centers", name: string): Promise<FinanceCatalogEntry> {
  const normalized = name.trim();
  if (!normalized) throw new Error("Informe um nome para o item.");
  return (await api.post<FinanceCatalogEnvelope<FinanceCatalogEntry>>(`/api/${resource}`, { name: normalized }, { retry: false, skipGlobalErrorHandler: true })).data;
}

async function removeCatalog(resource: "finance-categories" | "finance-cost-centers", id: string): Promise<void> {
  await api.delete(`/api/${resource}/${encodeURIComponent(id)}`, { retry: false, skipGlobalErrorHandler: true });
}

/**
 * F1-C3: o lançamento leva o id do centro de custo escolhido (pelo nome, no catálogo da empresa).
 * O perfil de acesso com escopo por centro de custo é decidido no servidor por esse id; sem
 * centro, ou com nome fora do catálogo, nenhum id vai (o servidor nega em vez de adivinhar).
 */
export function withCostCenterId<T extends Partial<Invoice>>(input: T, entries: readonly FinanceCatalogEntry[]): T {
  const entry = input.costCenter ? entries.find((item) => item.name === input.costCenter) : undefined;
  return { ...input, costCenterId: entry?.id };
}

export const financeService = {
  ...invoices,

  async setInvoiceStatus(id: string, status: InvoiceStatus) {
    const current = await invoices.getById(id).catch(() => undefined) as Invoice | undefined;
    const changedAt = now();
    const event = {
      at: changedAt,
      kind: status === "paga" ? "paid" : "status",
      message: `Status alterado para ${status}`,
    } satisfies NonNullable<Invoice["events"]>[number];

    return invoices.update(id, {
      status,
      ...(status === "paga" ? { paidAt: changedAt } : {}),
      events: [...(current?.events ?? []), event],
    });
  },
  async markAsPaid(id: string) {
    return financeService.setInvoiceStatus(id, "paga");
  },
  async markAsOverdue(id: string) {
    return financeService.setInvoiceStatus(id, "vencida");
  },
  async cancelInvoice(id: string) {
    return financeService.setInvoiceStatus(id, "cancelada");
  },
  async sendCharge(_id: string, _channel: "whatsapp" | "email" | "sms") {
    throw new Error("FINANCE_CHARGE_PROVIDER_UNAVAILABLE");
  },
  async createFromSale(sale: { customer: string; total: number; saleId: string }) {
    return invoices.create({
      customer: sale.customer,
      description: `Venda PDV #${sale.saleId}`,
      amount: sale.total,
      status: "paga",
      dueAt: now(),
      direction: "receber",
      origin: "pdv",
      paidAt: now(),
    });
  },
  async createFromContract(contract: { customer: string; amount: number; id: string }) {
    return invoices.create({
      customer: contract.customer,
      description: `Contrato #${contract.id}`,
      amount: contract.amount,
      status: "aberta",
      dueAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      direction: "receber",
      origin: "contrato",
      contractId: contract.id,
    });
  },
  async createFromWorkOrder(wo: { customer: string; amount: number; id: string }) {
    return invoices.create({
      customer: wo.customer,
      description: `Ordem de serviço #${wo.id}`,
      amount: wo.amount,
      status: "aberta",
      dueAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      direction: "receber",
      origin: "ordem",
    });
  },

  // ---- Meta: categories / cost centers ---------------------------------
  // In local-draft mode these live in the finance store; in REST mode they will
  // hit /api/finance/categories and /api/finance/cost-centers. Pages MUST
  // consume the hooks below instead of the store directly.
  async listCategories(): Promise<string[]> {
    if (runtime.USE_REST_API) return (await listCatalog("finance-categories")).map((item) => item.name);
    return finance().categories;
  },
  async addCategory(name: string): Promise<void> {
    if (runtime.USE_REST_API) { await addCatalog("finance-categories", name); return; }
    finance().addCategory(name);
  },
  async removeCategory(name: string): Promise<void> {
    if (runtime.USE_REST_API) { const entry = (await listCatalog("finance-categories")).find((item) => item.name === name); if (!entry) throw new Error("Categoria não encontrada."); await removeCatalog("finance-categories", entry.id); return; }
    finance().removeCategory(name);
  },
  async listCostCenterEntries(): Promise<FinanceCatalogEntry[]> {
    if (runtime.USE_REST_API) return listCatalog("finance-cost-centers");
    return finance().costCenters.map((name) => ({ id: name, name }));
  },
  async listCostCenters(): Promise<string[]> {
    if (runtime.USE_REST_API) return (await listCatalog("finance-cost-centers")).map((item) => item.name);
    return finance().costCenters;
  },
  async addCostCenter(name: string): Promise<void> {
    if (runtime.USE_REST_API) { await addCatalog("finance-cost-centers", name); return; }
    finance().addCostCenter(name);
  },
  async removeCostCenter(name: string): Promise<void> {
    if (runtime.USE_REST_API) { const entry = (await listCatalog("finance-cost-centers")).find((item) => item.name === name); if (!entry) throw new Error("Centro de custo não encontrado."); await removeCatalog("finance-cost-centers", entry.id); return; }
    finance().removeCostCenter(name);
  },
};

/** Reactive hook for the finance categories + cost centers taxonomy.
 *  Wraps the store today so the page stays store-agnostic; will be swapped
 *  for a REST query when the backend exposes /api/finance/{categories,cost-centers}. */
export function useFinanceMeta() {
  const companyId = useTenant().tenant.company.id;
  const queryClient = useQueryClient();
  const categories = useFinanceStore((s) => s.categories);
  const costCenters = useFinanceStore((s) => s.costCenters);
  const categoryQuery = useQuery({ queryKey: ["finance-catalog", companyId, "categories"], queryFn: () => financeService.listCategories(), enabled: runtime.USE_REST_API });
  const costCenterQuery = useQuery({ queryKey: ["finance-catalog", companyId, "cost-centers"], queryFn: () => financeService.listCostCenterEntries(), enabled: runtime.USE_REST_API });
  const costCenterEntries: FinanceCatalogEntry[] = runtime.USE_REST_API
    ? costCenterQuery.data ?? []
    : costCenters.map((name) => ({ id: name, name }));
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["finance-catalog", companyId] });
  const addCategoryMutation = useMutation({ mutationFn: financeService.addCategory, onSuccess: refresh });
  const removeCategoryMutation = useMutation({ mutationFn: financeService.removeCategory, onSuccess: refresh });
  const addCostCenterMutation = useMutation({ mutationFn: financeService.addCostCenter, onSuccess: refresh });
  const removeCostCenterMutation = useMutation({ mutationFn: financeService.removeCostCenter, onSuccess: refresh });
  return {
    categories: runtime.USE_REST_API ? categoryQuery.data ?? [] : categories,
    costCenters: costCenterEntries.map((entry) => entry.name),
    costCenterEntries,
    catalogStatus: runtime.USE_REST_API ? (categoryQuery.isLoading || costCenterQuery.isLoading ? "loading" as const : categoryQuery.isError || costCenterQuery.isError ? "error" as const : "ready" as const) : "local" as const,
    addCategory: (name: string) => runtime.USE_REST_API ? addCategoryMutation.mutateAsync(name) : financeService.addCategory(name),
    removeCategory: (name: string) => runtime.USE_REST_API ? removeCategoryMutation.mutateAsync(name) : financeService.removeCategory(name),
    addCostCenter: (name: string) => runtime.USE_REST_API ? addCostCenterMutation.mutateAsync(name) : financeService.addCostCenter(name),
    removeCostCenter: (name: string) => runtime.USE_REST_API ? removeCostCenterMutation.mutateAsync(name) : financeService.removeCostCenter(name),
  };
}

export type { Invoice, InvoiceDirection, InvoiceStatus };
