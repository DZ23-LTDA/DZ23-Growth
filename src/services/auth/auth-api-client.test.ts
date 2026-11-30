import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthApiClient } from "./auth-api-client";
import { setTenantIdProvider } from "@/lib/http/authBridge";

describe("AuthApiClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setTenantIdProvider(() => null);
  });

  it("does not send a stale tenant header while discovering identity at login", async () => {
    setTenantIdProvider(() => "co_acme");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { accessToken: "token", sessionId: "session" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await AuthApiClient.login({ email: "operator@another-tenant.test", password: "valid-password" });

    const [, init] = fetchSpy.mock.calls[0] ?? [];
    expect(new Headers(init?.headers).has("X-Tenant-Id")).toBe(false);
  });

  it("sends an explicit bearer token when hydrating /auth/me before the auth bridge is mounted", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            user: { id: "user-1", email: "admin@example.com" },
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    await AuthApiClient.me("boot-token");

    const [, init] = fetchSpy.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer boot-token");
  });

  it("refreshes through the HttpOnly cookie without sending a refresh secret in JSON", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: {
        accessToken: "memory-access-token",
        expiresAt: "2026-08-01T00:00:00.000Z",
        sessionId: "session-1",
        onboardingRequired: false,
        nextRoute: null,
      } }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );

    await AuthApiClient.refresh({ sessionId: "session-1" });

    const [, init] = fetchSpy.mock.calls[0] ?? [];
    expect(init?.credentials).toBe("include");
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: "session-1" });
    expect(String(init?.body)).not.toContain("refreshToken");
  });

  it("deduplicates concurrent refreshes for the same session", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await gate;
      return new Response(JSON.stringify({ success: true, data: {
        accessToken: "rotated-access-token",
        expiresAt: "2026-08-01T00:00:00.000Z",
        sessionId: "session-concurrent",
        onboardingRequired: false,
        nextRoute: null,
      } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const first = AuthApiClient.refresh({ sessionId: "session-concurrent" });
    const second = AuthApiClient.refresh({ sessionId: "session-concurrent" });
    release();

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("completes authenticated profile onboarding with the strict empty body", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            completed: true,
            completedAt: "2026-07-25T12:00:00.000Z",
            onboardingRequired: false,
            nextRoute: null,
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const result = await AuthApiClient.completeOnboardingProfile();

    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toContain("/api/onboarding/profile/complete");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe("{}");
    expect(result).toMatchObject({
      completed: true,
      onboardingRequired: false,
      nextRoute: null,
    });
  });

  it("changes the authenticated password through the backend contract", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { revokedOtherSessions: 2 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(AuthApiClient.changePassword({
      currentPassword: "SenhaAtual!Segura2026",
      newPassword: "NovaSenha!Segura2026",
    })).resolves.toEqual({ revokedOtherSessions: 2 });

    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toContain("/api/auth/password/change");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      currentPassword: "SenhaAtual!Segura2026",
      newPassword: "NovaSenha!Segura2026",
    });
  });
});
