import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import {
  completeOAuth,
  isOAuthProvider,
  useOAuthConnection,
  useOAuthMutations,
} from "@/services/integration-oauth.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })}>
      {children}
    </QueryClientProvider>
  );
}

describe("integration OAuth service", () => {
  afterEach(() => vi.clearAllMocks());

  it("recognizes only the OAuth providers backed by the secure contract", () => {
    expect(isOAuthProvider("google_workspace")).toBe(true);
    for (const retired of ["gmail", "google_drive", "google_calendar", "stripe"]) {
      expect(isOAuthProvider(retired)).toBe(false);
    }
  });

  it("loads grant metadata without requesting tokens", async () => {
    mockedApi.get.mockResolvedValueOnce({
      data: [{
        providerId: "google_workspace",
        status: "connected",
        grantedScopes: ["openid"],
        connectedAt: "2026-07-25T12:00:00.000Z",
        updatedAt: "2026-07-25T12:00:00.000Z",
      }],
    });
    const hook = renderHook(() => useOAuthConnection("google_workspace"), { wrapper });

    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true));
    expect(hook.result.current.connection?.status).toBe("connected");
    expect(mockedApi.get).toHaveBeenCalledWith(
      "/api/integration-oauth",
      expect.objectContaining({ retry: false }),
    );
  });

  it("uses backend start, callback and revocation endpoints", async () => {
    mockedApi.post
      .mockResolvedValueOnce({ data: { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth", expiresAt: "2026-07-25T12:10:00.000Z" } })
      .mockResolvedValueOnce({
        data: {
          providerId: "google_workspace",
          status: "connected",
          grantedScopes: ["openid"],
          connectedAt: "2026-07-25T12:00:00.000Z",
          updatedAt: "2026-07-25T12:00:00.000Z",
        },
      });
    mockedApi.delete.mockResolvedValueOnce({ data: { disconnected: true } });
    const hook = renderHook(() => useOAuthMutations("google_workspace"), { wrapper });

    await hook.result.current.start.mutateAsync();
    expect(mockedApi.post).toHaveBeenNthCalledWith(
      1,
      "/api/integration-oauth/google_workspace/start",
      undefined,
      expect.objectContaining({ retry: false }),
    );

    await expect(completeOAuth({
      providerId: "google_workspace",
      code: "authorization-code",
      state: "secure-state",
    })).resolves.toMatchObject({ status: "connected" });
    expect(mockedApi.post).toHaveBeenNthCalledWith(
      2,
      "/api/integration-oauth/callback",
      {
        providerId: "google_workspace",
        code: "authorization-code",
        state: "secure-state",
      },
      expect.objectContaining({ retry: false }),
    );

    await hook.result.current.disconnect.mutateAsync();
    expect(mockedApi.delete).toHaveBeenCalledWith(
      "/api/integration-oauth/google_workspace",
      expect.objectContaining({ retry: false }),
    );
  });
});
