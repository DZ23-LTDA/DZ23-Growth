import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { queryKeys } from "@/services/queryKeys";
import { financeService } from "@/services/finance.service";
import type { Invoice, InvoiceStatus } from "@/services/finance.service";

const useTid = () => useTenant().tenant.company.id;

export function useFinance() {
  const tid = useTid();
  return useQuery({
    queryKey: queryKeys.finance(tid),
    queryFn: () => financeService.list() as Promise<Invoice[]>,
  });
}

export function useCreateFinanceItem() {
  const qc = useQueryClient();
  const tid = useTid();
  return useMutation({
    mutationFn: (data: Partial<Invoice>) => financeService.create(data) as Promise<Invoice>,
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.finance(tid) }),
  });
}

export function useUpdateFinanceItem() {
  const qc = useQueryClient();
  const tid = useTid();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<Invoice> }) =>
      financeService.update(id, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.finance(tid) }),
  });
}

export function useDeleteFinanceItem() {
  const qc = useQueryClient();
  const tid = useTid();
  return useMutation({
    mutationFn: (id: string) => financeService.delete(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.finance(tid) }),
  });
}

export function useSetInvoiceStatus() {
  const qc = useQueryClient();
  const tid = useTid();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: InvoiceStatus }) =>
      financeService.setInvoiceStatus(id, status),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.finance(tid) }),
  });
}

export function useSendCharge() {
  return useMutation({
    mutationFn: ({ id, channel }: { id: string; channel: "whatsapp" | "email" | "sms" }) =>
      financeService.sendCharge(id, channel),
  });
}
