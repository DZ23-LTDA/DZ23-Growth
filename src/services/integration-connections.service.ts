import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";

// v1 (F0-B5): integrations a company configures on its own. Meta WhatsApp is
// operated by DZ23 Support, Stripe is platform-managed and Google Workspace
// connects through OAuth, so none of them accepts a credential here.
export const SELF_SERVICE_PROVIDER_IDS = [
  "evolution",
  "focus_nfe",
  // F4-J2 (DEC-69): chave de API do emissor fiscal principal, por empresa (a URL do serviço é do servidor).
  "open_notas_br",
  "resend",
  "smtp",
  "deepseek",
  "ollama_cloud",
] as const;

export type SelfServiceProviderId = (typeof SELF_SERVICE_PROVIDER_IDS)[number];

export interface IntegrationConnectionDto {
  id: string;
  tenantId: string;
  companyId: string;
  providerId: SelfServiceProviderId;
  status: "connected" | "pending_verification" | "error";
  /** F7-ON-AUTO: conta ligada pelo próprio DZ23. A empresa não troca, testa nem remove. */
  managed?: boolean;
  baseUrl?: string;
  webhookPath?: string;
  lastTestedAt: string;
  lastErrorCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmailSendInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailSendResult {
  id: string;
  accepted: boolean;
  provider: "resend" | "smtp";
}

type IntegrationCredentialInput =
  | { apiKey: string; baseUrl?: string }
  | { credentials: { apiKey: string; fromEmail: string; fromName?: string } }
  // Focus NFe com o RNTRC do transportador (8 dígitos), usado só no CT-e e no MDF-e.
  | { credentials: { apiKey: string; rntrc: string } }
  | { credentials: { model: string; bearerToken: string; baseUrl?: string } }
  | {
      credentials: {
        host: string;
        port: number;
        secure: boolean;
        username: string;
        password: string;
        fromEmail: string;
        fromName?: string;
      };
    };

interface ApiEnvelope<T> {
  data: T;
}

const queryKey = ["integration-connections"] as const;

export function isSelfServiceProvider(providerId: string): providerId is SelfServiceProviderId {
  return (SELF_SERVICE_PROVIDER_IDS as readonly string[]).includes(providerId);
}

async function listConnections(): Promise<IntegrationConnectionDto[]> {
  return (await api.get<ApiEnvelope<IntegrationConnectionDto[]>>("/api/integration-connections", {
    retry: false,
    skipGlobalErrorHandler: true,
  })).data;
}

export function useIntegrationConnections() {
  return useQuery({
    queryKey,
    queryFn: listConnections,
    staleTime: 30_000,
  });
}

export function useIntegrationConnectionState(providerId: string) {
  const query = useIntegrationConnections();
  return {
    ...query,
    connection: query.data?.find((item) => item.providerId === providerId),
  };
}

export function useIntegrationConnectionMutations(providerId: SelfServiceProviderId) {
  const client = useQueryClient();
  const invalidate = () => client.invalidateQueries({ queryKey });

  const connect = useMutation({
    mutationFn: async (input: IntegrationCredentialInput) => (
      await api.put<ApiEnvelope<IntegrationConnectionDto>>(
        providerId === "resend" || providerId === "smtp" || providerId === "ollama_cloud"
          || (providerId === "focus_nfe" && "credentials" in input)
          ? `/api/integration-connections/${providerId}/credentials`
          : `/api/integration-connections/${providerId}`,
        input,
        { retry: false, skipGlobalErrorHandler: true },
      )
    ).data,
    onSuccess: invalidate,
  });
  const sendEmail = useMutation({
    mutationFn: async (input: EmailSendInput) => (
      await api.post<ApiEnvelope<EmailSendResult>>(
        `/api/integration-connections/${providerId}/emails`,
        input,
        { retry: false, skipGlobalErrorHandler: true },
      )
    ).data,
  });
  const test = useMutation({
    mutationFn: async () => (
      await api.post<ApiEnvelope<IntegrationConnectionDto>>(
        `/api/integration-connections/${providerId}/test`,
        undefined,
        { retry: false, skipGlobalErrorHandler: true },
      )
    ).data,
    onSuccess: invalidate,
  });
  const disconnect = useMutation({
    mutationFn: async () => api.delete(
      `/api/integration-connections/${providerId}`,
      { retry: false, skipGlobalErrorHandler: true },
    ),
    onSuccess: invalidate,
  });

  return { connect, test, disconnect, sendEmail };
}
