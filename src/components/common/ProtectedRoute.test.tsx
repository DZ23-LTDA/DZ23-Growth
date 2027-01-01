import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { AuthContext, type AuthContextValue } from "@/contexts/auth-context";
import { useAuthStore } from "@/stores/authStore";
import { ProtectedRoute } from "./ProtectedRoute";

const authValue: AuthContextValue = {
  user: null,
  isAuthenticated: false,
  session: null,
  loading: false,
  signIn: vi.fn(),
  signInWithPasskey: vi.fn(),
  signInWithPasskeyStep: vi.fn(),
  signInWithGoogleCredential: vi.fn(),
  signInWithTotp: vi.fn(),
  signUp: vi.fn(),
  signOut: vi.fn(),
  refreshSession: vi.fn(),
  listSessions: vi.fn(),
  renameSession: vi.fn(),
  revokeSession: vi.fn(),
  revokeOtherSessions: vi.fn(),
  setRole: vi.fn(),
};

function renderProtectedRoute(value: AuthContextValue = authValue, initialPath = "/dashboard") {
  render(
    <AuthContext.Provider value={value}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/auth/login" element={<div>login</div>} />
          <Route
            path="/onboarding"
            element={
              <ProtectedRoute>
                <div>onboarding</div>
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard"
            element={
              <ProtectedRoute>
                <div>dashboard</div>
              </ProtectedRoute>
            }
          />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe("ProtectedRoute", () => {
  afterEach(() => {
    act(() => {
      useAuthStore.getState().clear();
    });
  });

  it("servidor fora na abertura: a sessão salva continua e a tela oferece tentar de novo", () => {
    act(() => useAuthStore.setState({ sessionId: "sessao-1" }));
    renderProtectedRoute({ ...authValue, serverUnavailable: true });
    expect(screen.getByText("O sistema não respondeu")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(screen.queryByText("login")).toBeNull();
  });

  it("sessão renovada, mas os dados da pessoa não vieram: mostra o aviso, não um painel vazio", () => {
    act(() => useAuthStore.setState({ sessionId: "sessao-1", accessToken: "token-novo", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    renderProtectedRoute({ ...authValue, serverUnavailable: true });
    expect(screen.getByText("O sistema não respondeu")).toBeInTheDocument();
    expect(screen.queryByText("dashboard")).toBeNull();
  });

  it("quem já entrou continua na tela, mesmo com o aviso de antes", () => {
    act(() => useAuthStore.setState({ sessionId: "sessao-1", accessToken: "token-novo" }));
    renderProtectedRoute({ ...authValue, isAuthenticated: true, serverUnavailable: true });
    expect(screen.getByText("dashboard")).toBeInTheDocument();
  });

  it("sem sessão salva, vai para a entrada mesmo com o servidor fora", () => {
    renderProtectedRoute({ ...authValue, serverUnavailable: true });
    expect(screen.getByText("login")).toBeInTheDocument();
  });

  it("allows a protected route while AuthContext is catching up to a persisted session", () => {
    act(() => {
      useAuthStore.getState().setSession({
        accessToken: "test-access-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: {
          id: "user-1",
          name: "Admin",
          email: "admin@example.com",
          role: "admin",
          permissions: [],
        },
        tenant: null,
        companies: [],
        memberships: [],
        permissions: [],
        effectiveRole: "admin",
      });
    });

    renderProtectedRoute();

    expect(screen.getByText("dashboard")).toBeInTheDocument();
  });

  it("redirects when neither AuthContext nor authStore has an active session", async () => {
    renderProtectedRoute();

    expect(await screen.findByText("login")).toBeInTheDocument();
  });

  it("forces an authenticated incomplete owner into onboarding", async () => {
    act(() => {
      useAuthStore.getState().setSession({
        accessToken: "owner-access-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: {
          id: "owner-1",
          name: "Owner",
          email: "owner@example.com",
          role: "admin",
          backendRole: "tenant_owner",
          permissions: [],
        },
        tenant: null,
        companies: [],
        memberships: [],
        permissions: [],
        effectiveRole: "admin",
        onboardingRequired: true,
        nextRoute: "/onboarding",
      });
    });

    renderProtectedRoute();

    expect(await screen.findByText("onboarding")).toBeInTheDocument();
    expect(screen.queryByText("dashboard")).not.toBeInTheDocument();
  });

  it("allows the mandatory onboarding route itself without a redirect loop", () => {
    act(() => {
      useAuthStore.getState().setSession({
        accessToken: "owner-access-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: {
          id: "owner-1",
          name: "Owner",
          email: "owner@example.com",
          role: "admin",
          permissions: [],
        },
        tenant: null,
        companies: [],
        memberships: [],
        permissions: [],
        effectiveRole: "admin",
        onboardingRequired: true,
        nextRoute: "/onboarding",
      });
    });

    renderProtectedRoute(authValue, "/onboarding");

    expect(screen.getByText("onboarding")).toBeInTheDocument();
  });

  it("does not force an invited member from stale persisted onboarding state", () => {
    act(() => {
      useAuthStore.getState().setSession({
        accessToken: "member-access-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: {
          id: "member-1",
          name: "Member",
          email: "member@example.com",
          role: "employee",
          backendRole: "member",
          permissions: [],
        },
        tenant: null,
        companies: [],
        memberships: [],
        permissions: [],
        effectiveRole: "employee",
        onboardingRequired: true,
        nextRoute: "/onboarding",
      });
    });

    renderProtectedRoute();

    expect(screen.getByText("dashboard")).toBeInTheDocument();
    expect(screen.queryByText("onboarding")).not.toBeInTheDocument();
  });
});
