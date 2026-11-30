import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import type { OAuthProviderId } from "@/services/integration-oauth.service";

type ApiEnvelope<T> = { data: T };
type ItemCollection<T> = { items: T[] };

export interface OAuthCalendarEvent {
  id: string;
  title?: string;
  startAt?: string;
  endAt?: string;
  location?: string;
  webUrl?: string;
  htmlLink?: string;
}

export interface CreateCalendarEventInput {
  title: string;
  startAt: string;
  endAt: string;
  timeZone?: string;
  description?: string;
  location?: string;
}

// v1 (F0-B5): Google Workspace calendar only.
export type OAuthOperationsProvider = "google";

const rootKey = ["integrations", "oauth-operations"] as const;

const paths = {
  google: {
    calendar: "/api/integrations/google/calendar/events",
  },
} as const;

// v1 (F0-B5): o único OAuth com operações é o Google Workspace (só a agenda).
export const OAUTH_OPERATIONS_PROVIDER: OAuthOperationsProvider = "google";

// F0-B7: operações por provedor de conexão OAuth; provedor fora da lista não tem operação.
const OPERATIONS_BY_CONNECTION_PROVIDER: Readonly<Record<string, OAuthOperationsProvider>> = {
  google_workspace: OAUTH_OPERATIONS_PROVIDER,
};

export function oauthOperationsProviderFor(providerId: OAuthProviderId): OAuthOperationsProvider | undefined {
  return Object.prototype.hasOwnProperty.call(OPERATIONS_BY_CONNECTION_PROVIDER, providerId)
    ? OPERATIONS_BY_CONNECTION_PROVIDER[providerId]
    : undefined;
}

export function useOAuthCalendarEvents(
  provider: OAuthOperationsProvider,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [...rootKey, provider, "calendar"],
    queryFn: async () => (
      await api.get<ApiEnvelope<ItemCollection<OAuthCalendarEvent>>>(
        paths[provider].calendar,
        { retry: false, skipGlobalErrorHandler: true },
      )
    ).data,
    enabled,
  });
}

export function useCreateOAuthCalendarEvent(provider: OAuthOperationsProvider) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateCalendarEventInput) => (
      await api.post<ApiEnvelope<OAuthCalendarEvent>>(
        paths[provider].calendar,
        input,
        {
          idempotencyKey: crypto.randomUUID(),
          retry: 1,
          skipGlobalErrorHandler: true,
        },
      )
    ).data,
    onSuccess: () => client.invalidateQueries({
      queryKey: [...rootKey, provider, "calendar"],
    }),
  });
}
