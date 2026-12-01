import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "./AuthContext";
import { useAuthStore } from "@/stores/authStore";

/**
 * F1-I4 (A07): o shell fica pronto quando a sessão salva foi confirmada (refresh + `/api/auth/me`,
 * que já traz o acesso efetivo). Estes testes travam o que deixava isso lento no navegador:
 *   - o refresh só saía no efeito, depois de a árvore inteira montar;
 *   - o `/me` só saía depois do render causado por gravar o token;
 */

const { refreshMock, meMock } = vi.hoisted(() => ({ refreshMock: vi.fn(), meMock: vi.fn() }));

vi.mock("@/services/auth/auth-api-client", () => ({
  AuthApiClient: {
    refresh: refreshMock,
    me: meMock,
    login: vi.fn(),
    logout: vi.fn(),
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

const tokens = {
  accessToken: "token-salvo",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  sessionId: "sessao-salva",
  onboardingRequired: false,
  nextRoute: null,
};

const meBody = {
  user: { id: "dono-a", email: "dono@example.com", name: "Dono", role: "tenant_owner" },
  companies: [{ companyId: "empresa-a", name: "Empresa A" }],
  activeCompanyId: "empresa-a",
  access: {
    profileId: "dono",
    profileName: "Dono",
    isOwner: true,
    grants: [{ resource: "customers", actions: ["view"], ownOnly: false }],
    scopes: { bankAccountIds: "all", costCenterIds: "all" },
  },
};

describe("AuthProvider — sessão salva confirmada sem esperar renders (F1-I4)", () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.getState().clear();
    refreshMock.mockReset();
    meMock.mockReset();
    localStorage.setItem("dz23.auth", JSON.stringify({ state: { sessionId: "sessao-salva" }, version: 3 }));
    // `clear()` marca pronto; a página recém-aberta ainda não está.
    useAuthStore.setState({ sessionId: "sessao-salva", ready: false });
    refreshMock.mockResolvedValue(tokens);
    meMock.mockResolvedValue(meBody);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useAuthStore.getState().clear();
  });

  it("o refresh sai no primeiro render, antes de os filhos renderizarem", async () => {
    const chamadasQuandoOFilhoRenderizou: number[] = [];
    function Filho() {
      chamadasQuandoOFilhoRenderizou.push(refreshMock.mock.calls.length);
      return null;
    }

    render(
      <AuthProvider>
        <Filho />
      </AuthProvider>,
    );

    expect(chamadasQuandoOFilhoRenderizou[0]).toBe(1);
    expect(refreshMock).toHaveBeenCalledWith({ sessionId: "sessao-salva" });
    await waitFor(() => expect(useAuthStore.getState().user?.id).toBe("dono-a"));
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(meMock).toHaveBeenCalledTimes(1);
  });

  it("o /me sai antes de o token novo ir para o store (sem render no meio)", async () => {
    const tokenNoStoreQuandoOMeSaiu: Array<string | null> = [];
    meMock.mockImplementation(() => {
      tokenNoStoreQuandoOMeSaiu.push(useAuthStore.getState().accessToken);
      return Promise.resolve(meBody);
    });

    render(<AuthProvider>{null}</AuthProvider>);

    await waitFor(() => expect(meMock).toHaveBeenCalledWith("token-salvo"));
    expect(tokenNoStoreQuandoOMeSaiu).toEqual([null]);
    await waitFor(() => expect(useAuthStore.getState().accessToken).toBe("token-salvo"));
  });

  it("não pede o /me da sessão antiga se outra sessão entrou enquanto o refresh rodava", async () => {
    let resolverRefresh!: (value: typeof tokens) => void;
    refreshMock.mockImplementation(() => new Promise<typeof tokens>((resolve) => { resolverRefresh = resolve; }));

    render(<AuthProvider>{null}</AuthProvider>);
    // Um login manual trocou a sessão salva antes de o refresh da antiga responder.
    act(() => useAuthStore.setState({ sessionId: "sessao-nova" }));
    await act(async () => resolverRefresh(tokens));

    expect(meMock).not.toHaveBeenCalled();
  });
});
