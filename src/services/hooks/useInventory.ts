import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { queryKeys } from "@/services/queryKeys";
import { inventoryService, type InventoryMovement, type NewInventoryMovement } from "@/services/inventory.service";

const useTid = () => useTenant().tenant.company.id;

export function useInventoryMovements(productId?: string, options: { enabled?: boolean } = {}) {
  const tid = useTid();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const queryKey = [...queryKeys.inventory(tid), productId ?? "all"] as const;
  useEffect(() => {
    if (!enabled)
      queryClient.removeQueries({
        queryKey: [...queryKeys.inventory(tid), productId ?? "all"],
        exact: true,
      });
  }, [enabled, productId, queryClient, tid]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => inventoryService.getMovements(productId),
    placeholderData: [],
    select: (data) => (enabled ? data : []),
  });
}

export function useLowStock() {
  const tid = useTid();
  return useQuery({
    queryKey: [...queryKeys.inventory(tid), "low"],
    queryFn: () => inventoryService.getLowStock(),
  });
}

export function useInventoryMeta(options: { enabled?: boolean } = {}) {
  const tid = useTid();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const queryKey = [...queryKeys.inventory(tid), "meta"] as const;
  useEffect(() => {
    if (!enabled)
      queryClient.removeQueries({ queryKey: [...queryKeys.inventory(tid), "meta"], exact: true });
  }, [enabled, queryClient, tid]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => inventoryService.getMeta(),
    placeholderData: {},
    select: (data) => (enabled ? data : {}),
  });
}

function useMv<T>(fn: (input: T) => Promise<unknown>) {
  const qc = useQueryClient();
  const tid = useTid();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.inventory(tid) });
      qc.invalidateQueries({ queryKey: queryKeys.products(tid) });
    },
  });
}

export function useRegisterMovement() {
  // FIX-O13B (T-O12-01): tipo de escrita (quantidade obrigatória), não o de leitura.
  return useMv((m: NewInventoryMovement) =>
    inventoryService.registerMovement(m),
  );
}
export function useEntry() {
  return useMv(
    ({ productId, quantity, reason }: { productId: string; quantity: number; reason?: string }) =>
      inventoryService.entry(productId, quantity, { reason }),
  );
}
export function useOutput() {
  return useMv(
    ({ productId, quantity, reason }: { productId: string; quantity: number; reason?: string }) =>
      inventoryService.output(productId, quantity, { reason }),
  );
}
export function useAdjust() {
  return useMv(
    ({ productId, quantity, reason }: { productId: string; quantity: number; reason?: string }) =>
      inventoryService.adjust(productId, quantity, { reason }),
  );
}
export function useSetProductMeta() {
  return useMv(
    ({
      productId,
      patch,
    }: {
      productId: string;
      patch: { minStock?: number; cost?: number; supplier?: string };
    }) => inventoryService.setProductMeta(productId, patch),
  );
}
