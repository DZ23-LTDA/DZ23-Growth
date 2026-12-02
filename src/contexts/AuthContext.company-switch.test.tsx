import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/authStore";

import { AuthProvider } from "./AuthContext";

const { refreshMock, meMock, loginMock, logoutMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  meMock: vi.fn(),
  loginMock: vi.fn(),
  logoutMock: vi.fn(),
}));

vi.mock("@/services/auth/auth-api-client", () => ({
  AuthApiClient: {
    refresh: refreshMock,
    me: meMock,
    login: loginMock,
    logout: logoutMock,
    googleConfig: vi.fn(),
    loginWithGoogle: vi.fn(),
    listSessions: vi.fn(),
    renameSession: vi.fn(),
    revokeSession: vi.fn(),
    revokeOtherSessions: vi.fn(),
  },
  assertApiModeConfigured: vi.fn(),
}));

vi.mock("@/services/auth/passkey-api-client", () => ({ PasskeyApiClient: { login: vi.fn() } }));

const login = {
  accessToken: "token-a",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  sessionId: "sess-a",
  onboardingRequired: false,
  nextRoute: null,
  user: { id: "u1", email: "dona@teste.local", name: "Dona", role: "tenant_owner" },
};

function Harness() {
  const { signIn, refreshSession, signOut, user } = useAuth();
  return (
    <>
      <button type="button" onClick={() => void signIn("dona@teste.local", "senha-de-teste")}>
        entrar
      </button>
      <button type="button" onClick={() => void refreshSession()}>
        renovar
      </button>
      <button type="button" onClick={() => void signOut()}>
        sair
      </button>
      <output data-testid="user">{user?.email ?? "none"}</output>
    </>
  );
}

/** O que `TenantProvider.switchTenant` faz no authStore quando o servidor reemite a sessão (E1). */
function simulateCompanySwitch() {
  useAuthStore.getState().setTokens({
    accessToken: "token-b",
    sessionId: "sess-b",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
}

beforeEach(() => {
  localStorage.clear();
  useAuthStore.getState().clear();
  refreshMock.mockReset();
  meMock.mockReset();
  loginMock.mockReset();
  logoutMock.mockReset();
  loginMock.mockResolvedValue(login);
  meMock.mockResolvedValue({ user: login.user });
  logoutMock.mockResolvedValue(undefined);
  refreshMock.mockResolvedValue({ ...login, accessToken: "token-b2", sessionId: "sess-b" });
});

describe("AuthProvider depois da troca de empresa (F1-E2)", () => {
  it("renova a sessão NOVA, não a que o servidor revogou na troca", async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "entrar" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("dona@teste.local"));

    simulateCompanySwitch();
    fireEvent.click(screen.getByRole("button", { name: "renovar" }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(refreshMock).toHaveBeenLastCalledWith({ sessionId: "sess-b" });
  });

  it("entrar e trocar de empresa não disparam renovação sozinhos (só a montagem renova a sessão salva)", async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "entrar" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("dona@teste.local"));
    simulateCompanySwitch();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("sair encerra a sessão NOVA no servidor", async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "entrar" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("dona@teste.local"));

    simulateCompanySwitch();
    fireEvent.click(screen.getByRole("button", { name: "sair" }));

    await waitFor(() => expect(logoutMock).toHaveBeenCalledWith({ sessionId: "sess-b" }));
  });
});
