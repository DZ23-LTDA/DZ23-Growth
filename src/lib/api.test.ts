import { afterEach, describe, expect, it, vi } from "vitest";
import { apiRequest, ApiError } from "./api";

describe("apiRequest", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes relative API paths to the official backend URL in API mode", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await apiRequest("/api/version", {
      retry: false,
      skipAuth: true,
      skipGlobalErrorHandler: true,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.dz23.com.br/api/version",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("rejects a successful HTML response instead of treating the SPA fallback as API data", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<!doctype html><html><body>SPA</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );

    await expect(apiRequest("/api/version", {
      retry: false,
      skipAuth: true,
      skipGlobalErrorHandler: true,
    })).rejects.toMatchObject({
      code: "parse",
      message: "A API respondeu em formato inesperado.",
      httpStatus: 200,
      details: { contentType: "text/html" },
    });
  });

  it("preserves canonical backend envelope error code and message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          data: null,
          error: {
            code: "LOGIN_MEMBERSHIP_NOT_FOUND",
            message: "Membership was not found.",
          },
          requestId: "req_test",
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    await expect(
      apiRequest("https://api.dz23.test/api/auth/login", {
        method: "POST",
        body: { email: "user@example.com", password: "invalid" },
        retry: false,
        skipAuth: true,
        skipGlobalErrorHandler: true,
      }),
    ).rejects.toMatchObject({
      code: "unauthorized",
      message: "Membership was not found.",
      requestId: "req_test",
      details: { serverCode: "LOGIN_MEMBERSHIP_NOT_FOUND" },
    } satisfies Partial<ApiError>);
  });
});

describe("isApiOrigin (F2-FIX5)", () => {
  it("token só vai para a origem da API", async () => {
    const { isApiOrigin } = await import("./api");
    const { API_URL } = await import("@/config/runtime");
    expect(isApiOrigin(new URL("/api/me", API_URL || window.location.origin).toString())).toBe(true);
    expect(isApiOrigin("https://evil.example.com/api/me")).toBe(false);
  });
});
