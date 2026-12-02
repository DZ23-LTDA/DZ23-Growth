import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { posService } from "@/services/pos.service";
import { queryKeys } from "@/services/queryKeys";
import type { SaleItem, SalePayment, CashMovementType } from "@/stores/posStore";

const useTid = () => useTenant().tenant.company.id;
const posKey = (tid: string) => ["pos", tid] as const;

export function usePosRegister() {
  const tid = useTid();
  return useQuery({
    queryKey: [...posKey(tid), "register"],
    queryFn: () => posService.getRegister(),
  });
}
export function usePosSales(options: { enabled?: boolean } = {}) {
  const tid = useTid();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const queryKey = [...posKey(tid), "sales"] as const;
  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey: [...posKey(tid), "sales"], exact: true });
  }, [enabled, queryClient, tid]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => posService.getSales(),
    placeholderData: [],
    select: (data) => (enabled ? data : []),
  });
}
export function usePosMovements() {
  const tid = useTid();
  return useQuery({
    queryKey: [...posKey(tid), "movements"],
    queryFn: () => posService.getMovements(),
  });
}
export function usePosOfflineMode() {
  const tid = useTid();
  return useQuery({
    queryKey: [...posKey(tid), "offline"],
    queryFn: () => posService.getOfflineMode(),
  });
}
export function usePosExpectedCash() {
  const tid = useTid();
  return useQuery({
    queryKey: [...posKey(tid), "expected"],
    queryFn: () => posService.getExpectedCash(),
  });
}
export function usePosDashboard() {
  const tid = useTid();
  return useQuery({
    queryKey: [...posKey(tid), "dashboard"],
    queryFn: () => posService.dashboard(),
  });
}

function useInvalidate() {
  const qc = useQueryClient();
  const tid = useTid();
  return () => {
    qc.invalidateQueries({ queryKey: posKey(tid) });
    qc.invalidateQueries({ queryKey: queryKeys.inventory(tid) });
    qc.invalidateQueries({ queryKey: queryKeys.finance(tid) });
    qc.invalidateQueries({ queryKey: queryKeys.products(tid) });
  };
}

export function useOpenRegister() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ operator, initial }: { operator: string; initial: number }) =>
      posService.openRegister(operator, initial),
    onSuccess: invalidate,
  });
}

export function useCloseRegister() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (payload: { informedAmount: number; notes?: string }) =>
      posService.closeRegister(payload),
    onSuccess: invalidate,
  });
}

export function useReopenRegister() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: () => posService.reopenRegister(), onSuccess: invalidate });
}

export function useCashMovement() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: {
      type: CashMovementType;
      amount: number;
      reason?: string;
      operator: string;
      /** F2-FIX5: chave estável por diálogo de sangria/suprimento aberto. */
      idempotencyKey?: string;
    }) => {
      const { idempotencyKey, ...movement } = input;
      return posService.registerCashMovement(movement, { idempotencyKey });
    },
    onSuccess: invalidate,
  });
}

export function useFinalizeSale() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (payload: {
      items: SaleItem[];
      payments: SalePayment[];
      discount: number;
      subtotal: number;
      total: number;
      clientId?: string;
      vendor?: string;
      observations?: string;
      /** F2-FIX5: chave estável por carrinho; reusada nas novas tentativas até a venda dar certo. */
      idempotencyKey?: string;
    }) => {
      const { idempotencyKey, ...sale } = payload;
      return posService.finalizeSale(sale, { idempotencyKey });
    },
    onSuccess: invalidate,
  });
}

export function useCancelSale() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { id: string; reason: string; operator: string }) =>
      posService.cancelSale(input),
    onSuccess: invalidate,
  });
}

export function useSyncOffline() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: () => posService.syncOffline(), onSuccess: invalidate });
}

export function useSetOfflineMode() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (v: boolean) => posService.setOfflineMode(v),
    onSuccess: invalidate,
  });
}
