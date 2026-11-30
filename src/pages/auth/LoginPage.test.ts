import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api";
import { loginErrorMessage } from "./loginErrorMessage";
import { postLoginTarget, safeRedirectTarget } from "./loginRedirect";

describe("loginErrorMessage", () => {
  it("shows invalid credentials for login 401", () => {
    const error = new ApiError({
      code: "unauthorized",
      message: "Sessao expirada.",
      httpStatus: 401,
    });

    expect(loginErrorMessage(error)).toBe("E-mail ou senha inválidos.");
  });

  it("keeps rate limit feedback actionable", () => {
    const error = new ApiError({
      code: "rate_limited",
      message: "Falha na requisição (HTTP 429).",
      httpStatus: 429,
    });

    expect(loginErrorMessage(error)).toBe("Muitas requisições. Aguarde alguns segundos.");
  });

  it("keeps network feedback distinct from HTTP/API responses", () => {
    const error = new ApiError({
      code: "network",
      message: "Não foi possível completar a requisição à API.",
    });

    expect(loginErrorMessage(error)).toBe(
      "Não foi possível conectar à API do DZ23. Verifique sua conexão e tente novamente.",
    );
  });

  it("keeps timeout feedback distinct from invalid credentials", () => {
    const error = new ApiError({
      code: "timeout",
      message: "Tempo esgotado.",
    });

    expect(loginErrorMessage(error)).toBe(
      "A API do DZ23 demorou para responder. Tente novamente em instantes.",
    );
  });
});

describe("safeRedirectTarget", () => {
  it("keeps local post-login routes from auth guards", () => {
    expect(safeRedirectTarget(encodeURIComponent("/admin-master/overview"))).toBe(
      "/admin-master/overview",
    );
  });

  it("falls back to dashboard for unsafe external redirects", () => {
    expect(safeRedirectTarget("https://evil.example/login")).toBe("/dashboard");
    expect(safeRedirectTarget("//evil.example/login")).toBe("/dashboard");
    expect(safeRedirectTarget(null)).toBe("/dashboard");
  });

  it("prioritizes mandatory onboarding over a requested protected route", () => {
    expect(postLoginTarget({
      requestedRoute: "/finance",
      onboardingRequired: true,
      nextRoute: "/onboarding",
      backendRole: "tenant_owner",
    })).toBe("/onboarding");
  });

  it("uses a safe requested route after onboarding is complete", () => {
    expect(postLoginTarget({
      requestedRoute: "/finance?tab=receber",
      onboardingRequired: false,
      nextRoute: null,
      backendRole: "tenant_owner",
    })).toBe("/finance?tab=receber");
  });

  it("ignores a stale onboarding flag for an invited member", () => {
    expect(postLoginTarget({
      requestedRoute: "/dashboard",
      onboardingRequired: true,
      nextRoute: "/onboarding",
      backendRole: "member",
    })).toBe("/dashboard");
  });
});
