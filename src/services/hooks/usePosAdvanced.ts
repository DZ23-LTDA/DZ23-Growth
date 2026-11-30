import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { runtime } from "@/config/runtime";
import { useTenant } from "@/hooks/useTenant";
import { posAdvancedService } from "@/services/posAdvanced.service";
import { usePosAdvancedStore } from "@/stores/posAdvancedStore";
import type { AuditEntry, CommissionEntry, CommissionRule, PosOperator, Quote, ReturnRecord, SuspendedSale } from "@/types/posAdvanced";
import type { Sale } from "@/stores/posStore";

const empty = { audit: [], suspended: [], quotes: [], returns: [], commissionRules: [], commissions: [], operators: [] };
function useAdvancedQuery() { const companyId = useTenant().tenant.company.id; return useQuery({ queryKey: ["pos", companyId, "advanced"], queryFn: posAdvancedService.get, enabled: runtime.USE_REST_API }); }
function useValue<K extends keyof typeof empty>(key: K) { const query = useAdvancedQuery(); const local = usePosAdvancedStore((state) => state[key]); return (runtime.USE_REST_API ? query.data?.[key] : local) ?? empty[key]; }
export const useAuditLog = () => useValue("audit") as AuditEntry[];
export const useSuspended = () => useValue("suspended") as SuspendedSale[];
export const useQuotes = () => useValue("quotes") as Quote[];
export const useReturns = () => useValue("returns") as ReturnRecord[];
export const useCommissionRules = () => useValue("commissionRules") as CommissionRule[];
export const useCommissions = () => useValue("commissions") as CommissionEntry[];
export const useOperators = () => useValue("operators") as PosOperator[];
export const useCurrentOperator = () => usePosAdvancedStore((state) => state.currentOperator);

export function usePosAdvancedActions() {
  const companyId = useTenant().tenant.company.id; const queryClient = useQueryClient(); const local = usePosAdvancedStore; const rules = useCommissionRules();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["pos", companyId, "advanced"] });
  const useMutationAction = <TArgs, TResult>(fn: (args: TArgs) => Promise<TResult>) => useMutation({ mutationFn: fn, onSuccess: refresh });
  const logMutation = useMutationAction(posAdvancedService.log); const suspendMutation = useMutationAction(posAdvancedService.suspend); const resumeMutation = useMutationAction(posAdvancedService.resume); const removeSuspendedMutation = useMutationAction(posAdvancedService.removeSuspended);
  const addQuoteMutation = useMutationAction(posAdvancedService.addQuote); const updateQuoteMutation = useMutationAction(({ id, patch }: { id: string; patch: Partial<Pick<Quote, "status" | "convertedSaleId">> }) => posAdvancedService.updateQuote(id, patch)); const removeQuoteMutation = useMutationAction(posAdvancedService.removeQuote);
  const addReturnMutation = useMutationAction(posAdvancedService.addReturn); const addRuleMutation = useMutationAction(posAdvancedService.addCommissionRule); const removeRuleMutation = useMutationAction(posAdvancedService.removeCommissionRule); const addCommissionMutation = useMutationAction(posAdvancedService.addCommission); const payCommissionMutation = useMutationAction(posAdvancedService.payCommission); const addOperatorMutation = useMutationAction(posAdvancedService.addOperator); const removeOperatorMutation = useMutationAction(posAdvancedService.removeOperator);
  return {
    log: (entry: Omit<AuditEntry, "id" | "createdAt">) => runtime.USE_REST_API ? logMutation.mutateAsync(entry) : Promise.resolve(local.getState().log(entry)),
    suspend: (entry: Omit<SuspendedSale, "id" | "createdAt">) => runtime.USE_REST_API ? suspendMutation.mutateAsync(entry) : Promise.resolve(local.getState().suspend(entry)),
    resume: (id: string) => runtime.USE_REST_API ? resumeMutation.mutateAsync(id) : Promise.resolve(local.getState().resume(id)),
    removeSuspended: (id: string) => runtime.USE_REST_API ? removeSuspendedMutation.mutateAsync(id) : Promise.resolve(local.getState().removeSuspended(id)),
    addQuote: (entry: Omit<Quote, "id" | "number" | "createdAt" | "status">) => runtime.USE_REST_API ? addQuoteMutation.mutateAsync(entry) : Promise.resolve(local.getState().addQuote(entry)),
    updateQuote: (id: string, patch: Partial<Pick<Quote, "status" | "convertedSaleId">>) => runtime.USE_REST_API ? updateQuoteMutation.mutateAsync({ id, patch }) : Promise.resolve(local.getState().updateQuote(id, patch)),
    removeQuote: (id: string) => runtime.USE_REST_API ? removeQuoteMutation.mutateAsync(id) : Promise.resolve(local.getState().removeQuote(id)),
    addReturn: (entry: Omit<ReturnRecord, "id" | "createdAt">) => runtime.USE_REST_API ? addReturnMutation.mutateAsync(entry) : Promise.resolve(local.getState().addReturn(entry)),
    addCommissionRule: (entry: Omit<CommissionRule, "id">) => runtime.USE_REST_API ? addRuleMutation.mutateAsync(entry) : Promise.resolve(local.getState().addCommissionRule(entry)),
    removeCommissionRule: (id: string) => runtime.USE_REST_API ? removeRuleMutation.mutateAsync(id) : Promise.resolve(local.getState().removeCommissionRule(id)),
    addCommission: (entry: Omit<CommissionEntry, "id" | "createdAt" | "paid">) => runtime.USE_REST_API ? addCommissionMutation.mutateAsync(entry) : Promise.resolve(local.getState().addCommission(entry)),
    payCommission: (id: string) => runtime.USE_REST_API ? payCommissionMutation.mutateAsync(id) : Promise.resolve(local.getState().payCommission(id)),
    addOperator: (entry: { name: string; pin: string; role: PosOperator["role"] }) => runtime.USE_REST_API ? addOperatorMutation.mutateAsync(entry) : Promise.resolve(local.getState().addOperator(entry)),
    removeOperator: (id: string) => runtime.USE_REST_API ? removeOperatorMutation.mutateAsync(id) : Promise.resolve(local.getState().removeOperator(id)),
    setCurrentOperator: local.getState().setCurrentOperator,
    computeCommission: (sale: Sale) => posAdvancedService.computeCommission(sale, rules),
    registerSaleCommission: async (sale: Sale) => { const commission = posAdvancedService.computeCommission(sale, rules); if (commission) await (runtime.USE_REST_API ? addCommissionMutation.mutateAsync({ saleId: sale.id, vendor: commission.vendor, base: sale.total, percent: commission.percent, amount: commission.amount }) : Promise.resolve(local.getState().addCommission({ saleId: sale.id, vendor: commission.vendor, base: sale.total, percent: commission.percent, amount: commission.amount }))); },
  };
}
