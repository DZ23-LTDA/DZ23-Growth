import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";

// v1 (F0-B5): the only OAuth integration is Google Workspace (login and calendar).
export const OAUTH_PROVIDER_IDS = [
  "google_workspace",
] as const;

export type OAuthProviderId = (typeof OAUTH_PROVIDER_IDS)[number];

export interface OAuthConnectionDto {
  providerId: OAuthProviderId;
  status: "connected" | "expired" | "error";
  accountLabel?: string;
  grantedScopes: string[];
  expiresAt?: string;
  connectedAt: string;
  updatedAt: string;
}

interface ApiEnvelope<T> {
  data: T;
}

interface OAuthStartResponse {
  authorizationUrl: string;
  expiresAt: string;
}

const queryKey = ["integration-oauth-connections"] as const;

export function isOAuthProvider(providerId: string): providerId is OAuthProviderId {
  return (OAUTH_PROVIDER_IDS as readonly string[]).includes(providerId);
}

async function listOAuthConnections(): Promise<OAuthConnectionDto[]> {
  return (await api.get<ApiEnvelope<OAuthConnectionDto[]>>(
    "/api/integration-oauth",
    { retry: false, skipGlobalErrorHandler: true },
  )).data;
}

export function useOAuthConnections() {
  return useQuery({
    queryKey,
    queryFn: listOAuthConnections,
    staleTime: 30_000,
  });
}

export function useOAuthConnection(providerId: string) {
  const query = useOAuthConnections();
  return {
    ...query,
    connection: query.data?.find((item) => item.providerId === providerId),
  };
}

export function useOAuthMutations(providerId: OAuthProviderId) {
  const client = useQueryClient();
  const invalidate = () => client.invalidateQueries({ queryKey });

  const start = useMutation({
    mutationFn: async () => (
      await api.post<ApiEnvelope<OAuthStartResponse>>(
        `/api/integration-oauth/${providerId}/start`,
        undefined,
        { retry: false, skipGlobalErrorHandler: true },
      )
    ).data,
  });

  const disconnect = useMutation({
    mutationFn: async () => api.delete(
      `/api/integration-oauth/${providerId}`,
      { retry: false, skipGlobalErrorHandler: true },
    ),
    onSuccess: invalidate,
  });

  return { start, disconnect };
}

export async function completeOAuth(input: {
  providerId: OAuthProviderId;
  code: string;
  state: string;
}): Promise<OAuthConnectionDto> {
  return (await api.post<ApiEnvelope<OAuthConnectionDto>>(
    "/api/integration-oauth/callback",
    input,
    { retry: false, skipGlobalErrorHandler: true },
  )).data;
}
