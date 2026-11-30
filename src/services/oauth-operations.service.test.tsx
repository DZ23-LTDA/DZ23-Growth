import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import * as operations from "@/services/oauth-operations.service";
import {
  oauthOperationsProviderFor,
  useCreateOAuthCalendarEvent,
  useOAuthCalendarEvents,
} from "@/services/oauth-operations.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("OAuth operations service", () => {
  beforeEach(() => vi.clearAllMocks());

  it("maps Google Workspace to the Google runtime and exposes no mail or drive hooks", () => {
    // F0-B7 (auditoria da B6): o teste comparava a constante com ela mesma; agora confere o mapeamento.
    expect(oauthOperationsProviderFor("google_workspace")).toBe("google");
    expect(oauthOperationsProviderFor("provedor_sem_operacao" as never)).toBeUndefined();
    const exported = operations as unknown as Record<string, unknown>;
    for (const retired of ["useOAuthMailMessages", "useSendOAuthMail", "useOAuthDriveItems", "useCreateOAuthDriveFolder", "useUploadOAuthDriveFile"]) {
      expect(exported[retired]).toBeUndefined();
    }
  });

  it("loads Google calendar events from the protected contract", async () => {
    mockedApi.get.mockResolvedValue({ data: { items: [] } });
    const { result } = renderHook(
      () => useOAuthCalendarEvents("google", true),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockedApi.get).toHaveBeenCalledWith(
      "/api/integrations/google/calendar/events",
      { retry: false, skipGlobalErrorHandler: true },
    );
  });

  it("creates a Google calendar event using an idempotent protected request", async () => {
    mockedApi.post.mockResolvedValue({ data: { id: "event-1" } });
    const { result } = renderHook(
      () => useCreateOAuthCalendarEvent("google"),
      { wrapper: createWrapper() },
    );
    const input = {
      title: "Reunião",
      startAt: "2026-07-26T13:00:00.000Z",
      endAt: "2026-07-26T14:00:00.000Z",
    };
    await act(async () => {
      await result.current.mutateAsync(input);
    });
    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/integrations/google/calendar/events",
      input,
      expect.objectContaining({ idempotencyKey: expect.any(String), retry: 1, skipGlobalErrorHandler: true }),
    );
  });
});
