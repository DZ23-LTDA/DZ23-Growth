import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { PasskeyApiClient } from "./passkey-api-client";

const startAuthentication = vi.hoisted(() => vi.fn());

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication,
  startRegistration: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: { post: vi.fn(), get: vi.fn(), delete: vi.fn() },
}));

describe("PasskeyApiClient.stepUp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.getState().clear();
  });

  it("confirms WebAuthn and replaces only the access credentials for the current session", async () => {
    const options = { challenge: "challenge", rpId: "app.dz23.com.br" };
    const credential = { id: "credential", response: {} };
    const elevated = {
      accessToken: "elevated-access-token",
      sessionId: "33333333-3333-4333-8333-333333333333",
      expiresAt: "2026-08-11T21:00:00.000Z",
      authenticationMethods: ["webauthn"],
      authenticatedAt: "2026-08-11T20:45:00.000Z",
    };
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: options } as never)
      .mockResolvedValueOnce({ data: elevated } as never);
    startAuthentication.mockResolvedValue(credential);

    await expect(PasskeyApiClient.stepUp()).resolves.toEqual(elevated);

    expect(api.post).toHaveBeenNthCalledWith(1, "/api/auth/passkeys/step-up/options", {}, expect.objectContaining({ retry: false }));
    expect(api.post).toHaveBeenNthCalledWith(2, "/api/auth/passkeys/step-up/verify", { response: credential }, expect.objectContaining({ retry: false }));
    expect(useAuthStore.getState()).toMatchObject({ accessToken: elevated.accessToken, sessionId: elevated.sessionId, expiresAt: elevated.expiresAt });
  });
});
