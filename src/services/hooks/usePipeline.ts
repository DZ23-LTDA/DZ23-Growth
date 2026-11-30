/**
 * TanStack Query hooks for pipeline/CRM. Tenant-scoped keys, optimistic
 * cache invalidation. Pages MUST consume these instead of usePipelineStore.
 */
import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useTenant } from "@/hooks/useTenant";
import { queryKeys } from "@/services/queryKeys";
import { groupDealsIntoColumns, pipelineService } from "@/services/pipeline.service";
import type { PipelineDeal } from "@/types/domain";

function useTenantId() {
  return useTenant().tenant.company.id;
}

export function useDeals(options: { enabled?: boolean } = {}) {
  const tenantId = useTenantId();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const queryKey = queryKeys.crm(tenantId);
  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey: queryKeys.crm(tenantId), exact: true });
  }, [enabled, queryClient, tenantId]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => pipelineService.listDeals(),
    select: (data) => enabled ? groupDealsIntoColumns(data) : [],
  });
}

export function useCreateDeal() {
  const qc = useQueryClient();
  const tenantId = useTenantId();
  return useMutation({
    mutationFn: ({ columnId, data }: { columnId: string; data: Omit<PipelineDeal, "id"> }) =>
      pipelineService.create(columnId, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.crm(tenantId) }),
  });
}

export function useUpdateDeal() {
  const qc = useQueryClient();
  const tenantId = useTenantId();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<PipelineDeal> }) =>
      pipelineService.update(id, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.crm(tenantId) }),
  });
}

export function useDeleteDeal() {
  const qc = useQueryClient();
  const tenantId = useTenantId();
  return useMutation({
    mutationFn: (id: string) => pipelineService.delete(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.crm(tenantId) }),
  });
}

export function useMoveDeal() {
  const qc = useQueryClient();
  const tenantId = useTenantId();
  return useMutation({
    mutationFn: ({ id, toColumnId }: { id: string; toColumnId: string }) =>
      pipelineService.moveDeal(id, toColumnId),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: queryKeys.crm(tenantId) });
      if (result) {
        toast.success("Oportunidade movida", {
          description: `${result.deal.contact} → ${result.toTitle}`,
        });
      }
    },
  });
}

export function useMarkDealWon() {
  const qc = useQueryClient();
  const tenantId = useTenantId();
  return useMutation({
    mutationFn: (id: string) => pipelineService.markWon(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.crm(tenantId) }),
  });
}

export function useMarkDealLost() {
  const qc = useQueryClient();
  const tenantId = useTenantId();
  return useMutation({
    mutationFn: (id: string) => pipelineService.markLost(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.crm(tenantId) }),
  });
}
