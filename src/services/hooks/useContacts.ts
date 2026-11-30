/**
 * Official entity hook pattern — Contacts.
 *
 * Use these hooks in pages/components instead of touching the underlying
 * store. They wrap TanStack Query around the official service layer for
 * cache, optimistic updates and invalidation.
 */

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { contactsService } from "@/services";
import { queryKeys } from "@/services/queryKeys";
import { useTenant } from "@/hooks/useTenant";
import type { Client } from "@/types/sofia";

export function useContacts(options: { enabled?: boolean } = {}) {
  const { tenant } = useTenant();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const tenantId = tenant.company.id;
  const queryKey = queryKeys.contacts(tenantId);
  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey: queryKeys.contacts(tenantId), exact: true });
  }, [enabled, queryClient, tenantId]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => contactsService.list() as Promise<Client[]>,
    select: (data) => enabled ? data : [],
  });
}

export function useCreateContact() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: (data: Partial<Client>) =>
      contactsService.create(data) as Promise<Client>,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.contacts(tenant.company.id) });
    },
  });
}

export function useUpdateContact() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<Client> }) =>
      contactsService.update(id, patch) as Promise<Client | undefined>,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.contacts(tenant.company.id) });
    },
  });
}

export function useDeleteContact() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: (id: string) => contactsService.delete(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.contacts(tenant.company.id) });
    },
  });
}
