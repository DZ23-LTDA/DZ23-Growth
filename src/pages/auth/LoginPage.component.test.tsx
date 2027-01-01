import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { AuthContext, type AuthContextValue } from "@/contexts/auth-context";
import { useAuthStore } from "@/stores/authStore";
import { LoginPage } from "./LoginPage";

const { googleConfigMock, mountGoogleSignInButtonMock } = vi.hoisted(() => ({
  googleConfigMock: vi.fn(),
  mountGoogleSignInButtonMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/services/auth/auth-api-client", () => ({
  AuthApiClient: {
    googleConfig: googleConfigMock,
  },
}));

vi.mock("@/services/auth/google-identity-client", () => ({
  mountGoogleSignInButton: mountGoogleSignInButtonMock,
}));

const baseAuth: AuthContextValue = {
  user: null,
  session: null,
  isAuthenticated: false,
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

function renderLogin(auth: AuthContextValue, entry = "/auth/login") {
  render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/auth/login" element={<LoginPage />} />
          <Route path="/dashboard" element={<div>dashboard autenticado</div>} />
          <Route path="/dashboard/tarefas" element={<div>tarefas autenticadas</div>} />
          <Route path="/onboarding" element={<div>onboarding obrigatório</div>} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe("LoginPage session handling", () => {
  beforeEach(() => {
    googleConfigMock.mockReset();
    mountGoogleSignInButtonMock.mockClear();
    googleConfigMock.mockResolvedValue({
      enabled: true,
      clientId: "638003907971-test-google-client.apps.googleusercontent.com",
    });
  });

  afterEach(() => {
    act(() => useAuthStore.getState().clear());
  });

  it("shows the login form while validating a persisted session", async () => {
    renderLogin({ ...baseAuth, loading: true });

    expect(screen.getByRole("status")).toHaveTextContent("Validando sua sessão anterior");
    expect(screen.getByRole("button", { name: "Entrar" })).toBeInTheDocument();
    // F0-D9 (A26): a configuração do Google chega depois do primeiro render; o teste espera o
    // botão do Google ser montado em vez de terminar com a atualização pendente (aviso de act).
    await waitFor(() => expect(mountGoogleSignInButtonMock).toHaveBeenCalled());
  });

  it("redirects an already authenticated user to the requested safe page", () => {
    act(() => {
      useAuthStore.getState().setSession({
        accessToken: "active-access-token",
        sessionId: "active-session",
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
        onboardingRequired: false,
        nextRoute: null,
      });
    });

    renderLogin({
      ...baseAuth,
      isAuthenticated: true,
      user: useAuthStore.getState().user,
    }, "/auth/login?redirect=%2Fdashboard%2Ftarefas");

    expect(screen.getByText("tarefas autenticadas")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Entrar" })).not.toBeInTheDocument();
  });

  it("preserves mandatory onboarding for an authenticated owner", () => {
    act(() => {
      useAuthStore.getState().setSession({
        accessToken: "owner-access-token",
        sessionId: "owner-session",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: {
          id: "owner-2",
          name: "Owner",
          email: "owner2@example.com",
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

    renderLogin({
      ...baseAuth,
      isAuthenticated: true,
      user: useAuthStore.getState().user,
    });

    expect(screen.getByText("onboarding obrigatório")).toBeInTheDocument();
  });

  it("mounts Google sign-in using the runtime clientId returned by the API", async () => {
    renderLogin(baseAuth);

    await waitFor(() => expect(googleConfigMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mountGoogleSignInButtonMock).toHaveBeenCalledTimes(1));
    expect(mountGoogleSignInButtonMock).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      "638003907971-test-google-client.apps.googleusercontent.com",
      expect.any(Function),
    );
  });
});
