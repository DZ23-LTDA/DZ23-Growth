import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { MissionId, MissionsResponse } from "@/app/modules/missions";
import { useSignedOut } from "@/hooks/useSignedOut";
import { useTenant } from "@/hooks/useTenant";
import { api } from "@/lib/api";

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) return (value as ApiEnvelope<T>).data as T;
  return value as T;
}

const REQUEST_OPTIONS = { retry: false, skipGlobalErrorHandler: true } as const;

/**
 * Missões de primeiro uso (F1-F2). O servidor calcula tudo para a empresa da sessão; o
 * navegador só mostra. A chave do cache leva a empresa, para a troca de empresa (E2) nunca
 * mostrar o progresso da anterior.
 */
export const MissionsApi = {
  async list(): Promise<MissionsResponse> {
    return unwrap(await api.get<ApiEnvelope<MissionsResponse>>("/api/onboarding/missions", REQUEST_OPTIONS));
  },
  async dismiss(id: MissionId): Promise<MissionsResponse> {
    return unwrap(await api.post<ApiEnvelope<MissionsResponse>>(`/api/onboarding/missions/${encodeURIComponent(id)}/dismiss`, undefined, REQUEST_OPTIONS));
  },
  async restore(id: MissionId): Promise<MissionsResponse> {
    return unwrap(await api.post<ApiEnvelope<MissionsResponse>>(`/api/onboarding/missions/${encodeURIComponent(id)}/restore`, undefined, REQUEST_OPTIONS));
  },
};

export function missionsQueryKey(companyId: string) {
  return ["onboarding-missions", companyId] as const;
}

export function useMissions() {
  const signedOut = useSignedOut();
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  return useQuery({
    queryKey: missionsQueryKey(companyId),
    queryFn: () => MissionsApi.list(),
    enabled: Boolean(companyId) && !signedOut,
    retry: false,
    staleTime: 60_000,
  });
}

/** Dispensar ou trazer de volta. A resposta do servidor já é o novo progresso. */
export function useMissionAction() {
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: MissionId; action: "dismiss" | "restore" }) =>
      action === "dismiss" ? MissionsApi.dismiss(id) : MissionsApi.restore(id),
    onSuccess: (data) => {
      queryClient.setQueryData(missionsQueryKey(companyId), data);
    },
  });
}
