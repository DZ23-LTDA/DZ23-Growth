import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { developerService } from "@/services/developer.service";
import { runtime } from "@/config/runtime";
import type {
  ApiKey,
  ApiKeyPermission,
  ApiTesterRequest,
  DeveloperEnvironment,
  WebhookEndpoint,
  WebhookEventName,
} from "@/types/developer";

const keyBase = (tenantId: string) => ["developer", tenantId] as const;

export function useApiKeys() {
  const { tenant } = useTenant();
  return useQuery({
    queryKey: [...keyBase(tenant.company.id), "apiKeys"] as const,
    queryFn: async () => developerService.listApiKeys(),
  });
}

export function useCreateApiKey() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async (input: {
      name: string; description?: string; environment: DeveloperEnvironment;
      permissions: ApiKeyPermission[]; expiresAt?: string; ipAllowlist?: string[];
    }) => developerService.createApiKey(input),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useUpdateApiKey() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: Partial<ApiKey> }) =>
      developerService.updateApiKey(id, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useToggleApiKey() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async ({ id, active }: { id: string; active: boolean }) => developerService.toggleApiKey(id, active),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useRevokeApiKey() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async (id: string) => developerService.revokeApiKey(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useWebhooks() {
  const { tenant } = useTenant();
  return useQuery({
    queryKey: [...keyBase(tenant.company.id), "webhooks"] as const,
    queryFn: async () => developerService.listWebhooks(),
  });
}

export function useCreateWebhook() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async (input: Omit<WebhookEndpoint, "id" | "createdAt" | "secretMasked"> & { secret?: string }) =>
      developerService.createWebhook(input),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useUpdateWebhook() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: Partial<WebhookEndpoint> }) =>
      developerService.updateWebhook(id, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useDeleteWebhook() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async (id: string) => developerService.deleteWebhook(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useToggleWebhook() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async ({ id, active }: { id: string; active: boolean }) => developerService.toggleWebhook(id, active),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useTestWebhook() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async ({ id, event }: { id: string; event?: WebhookEventName }) =>
      developerService.testWebhook(id, event),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useApiLogs() {
  const { tenant } = useTenant();
  return useQuery({
    queryKey: [...keyBase(tenant.company.id), "logs"] as const,
    queryFn: async () => developerService.listApiLogs(),
  });
}

export function useClearApiLogs() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async () => developerService.clearApiLogs(),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useApiEvents() {
  return useQuery({ queryKey: ["developer", "events"], queryFn: async () => developerService.listApiEvents() });
}

export function useRecordLocalApiEvent() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async ({ event, environment }: { event: WebhookEventName; environment: DeveloperEnvironment }) => developerService.dispatchEvent(event, environment),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}

export function useApiTester() {
  const qc = useQueryClient();
  const { tenant } = useTenant();
  return useMutation({
    mutationFn: async (req: ApiTesterRequest) => developerService.testEndpoint(req),
    onSuccess: () => qc.invalidateQueries({ queryKey: keyBase(tenant.company.id) }),
  });
}
