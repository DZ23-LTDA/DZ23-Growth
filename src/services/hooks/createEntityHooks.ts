/**
 * Generic factory that builds the canonical {useList, useCreate, useUpdate,
 * useDelete} quartet for an entity backed by an `ICrudService<T>`. Mirrors the
 * hand-written `useContacts`/`useProducts` pattern so every entity gets the
 * same tenant-scoped TanStack Query behavior with zero boilerplate.
 *
 * Pages MUST consume these hooks instead of touching Zustand stores directly.
 *
 * Mutations invalidate the entity's own list key AND every sibling list key
 * defined in `INVALIDATION_MAP`, so cross-domain caches (e.g. finance ->
 * reports) stay coherent without ad-hoc invalidation in every page.
 */

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import type { ICrudService } from "@/services/types";
import { invalidationKeysFor, type DomainKey, queryKeys } from "@/services/queryKeys";

type QueryKeyFactory = (tenantId: string) => readonly unknown[];

interface EntityHookOptions {
  /** Optional domain key — when provided, mutations also invalidate the
   *  sibling domains declared in INVALIDATION_MAP. */
  domain?: DomainKey;
}

interface EntityListOptions {
  enabled?: boolean;
}

export function createEntityHooks<T>(
  service: ICrudService<T>,
  keyFor: QueryKeyFactory,
  options: EntityHookOptions = {},
) {
  const invalidateAll = (qc: ReturnType<typeof useQueryClient>, tenantId: string) => {
    if (options.domain) {
      for (const key of invalidationKeysFor(options.domain, tenantId)) {
        qc.invalidateQueries({ queryKey: key });
      }
    } else {
      qc.invalidateQueries({ queryKey: keyFor(tenantId) });
    }
  };

  function useList(listOptions: EntityListOptions = {}) {
    const { tenant } = useTenant();
    const queryClient = useQueryClient();
    const enabled = listOptions.enabled ?? true;
    const tenantId = tenant.company.id;

    useEffect(() => {
      if (!enabled) {
        queryClient.removeQueries({ queryKey: keyFor(tenantId), exact: true });
      }
    }, [enabled, queryClient, tenantId]);

    return useQuery({
      enabled,
      queryKey: keyFor(tenantId),
      queryFn: () => service.list() as Promise<T[]>,
      placeholderData: [],
      select: (data) => (enabled ? data : []),
    });
  }

  function useDetail(id: string | undefined) {
    const { tenant } = useTenant();
    const domain = options.domain;
    return useQuery({
      enabled: !!id,
      queryKey: domain
        ? queryKeys.detail(domain, tenant.company.id, id ?? "")
        : [...keyFor(tenant.company.id), "detail", id ?? ""],
      queryFn: () => service.getById(id as string) as Promise<T | undefined>,
    });
  }

  function useCreate() {
    const qc = useQueryClient();
    const { tenant } = useTenant();
    return useMutation({
      mutationFn: (data: Partial<T>) => service.create(data) as Promise<T>,
      onSuccess: () => invalidateAll(qc, tenant.company.id),
    });
  }

  function useUpdate() {
    const qc = useQueryClient();
    const { tenant } = useTenant();
    return useMutation({
      mutationFn: ({ id, patch }: { id: string; patch: Partial<T> }) =>
        service.update(id, patch) as Promise<T | undefined>,
      onSuccess: () => invalidateAll(qc, tenant.company.id),
    });
  }

  function useRemove() {
    const qc = useQueryClient();
    const { tenant } = useTenant();
    return useMutation({
      mutationFn: (id: string) => service.delete(id),
      onSuccess: () => invalidateAll(qc, tenant.company.id),
    });
  }

  return { useList, useDetail, useCreate, useUpdate, useRemove };
}
