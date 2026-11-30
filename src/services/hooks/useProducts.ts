/**
 * Official entity hook pattern — Products. Mirrors useContacts. See its
 * file header for the rationale.
 */

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { productsService } from "@/services";
import { queryKeys } from "@/services/queryKeys";
import { useTenant } from "@/hooks/useTenant";
import type { Product } from "@/types/sofia";

export function useProducts(options: { enabled?: boolean } = {}) {
  const { tenant } = useTenant();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const tenantId = tenant.company.id;
  const queryKey = queryKeys.products(tenantId);
  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey: queryKeys.products(tenantId), exact: true });
  }, [enabled, queryClient, tenantId]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => productsService.list() as Promise<Product[]>,
    select: (data) => enabled ? data : [],
  });
}

export function useCreateProduct() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: (data: Partial<Product>) =>
      productsService.create(data) as Promise<Product>,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.products(tenant.company.id) });
    },
  });
}

export function useUpdateProduct() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<Product> }) =>
      productsService.update(id, patch) as Promise<Product | undefined>,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.products(tenant.company.id) });
    },
  });
}

export function useDeleteProduct() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: (id: string) => productsService.delete(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.products(tenant.company.id) });
    },
  });
}
