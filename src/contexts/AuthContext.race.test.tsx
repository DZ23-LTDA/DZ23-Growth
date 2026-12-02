import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "./AuthContext";
import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/authStore";
import { ApiError } from "@/lib/http/ApiError";

const { refreshMock, meMock, loginMock, logoutMock, googleMock, passkeyMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  meMock: vi.fn(),
  loginMock: vi.fn(),
  logoutMock: vi.fn(),
  googleMock: vi.fn(),
  passkeyMock: vi.fn(),
}));

vi.mock("@/services/auth/auth-api-client", () => ({
  AuthApiClient: {
    refresh: refreshMock,
    me: meMock,
    login: loginMock,
    logout: logoutMock,
    googleConfig: vi.fn(),
    loginWithGoogle: googleMock,
    listSessions: vi.fn(),
    renameSession: vi.fn(),
    revokeSession: vi.fn(),
    revokeOtherSessions: vi.fn(),
  },
  assertApiModeConfigured: vi.fn(),
}));

vi.mock("@/services/auth/passkey-api-client", () => ({
  PasskeyApiClient: { login: passkeyMock },
}));

function Harness() {
  const {
    signIn,
    signInWithGoogleCredential,
    signInWithPasskey,
    refreshSession,
    signOut,
    user,
    session,
  } = useAuth();
  return (
    <>
      <button type="button" onClick={() => void signIn("new@example.com", "password")}>
        login-new
      </button>
      <button type="button" onClick={() => void signIn("other@example.com", "password")}>
        login-other
      </button>
      <button
        type="button"
        onClick={() => void signInWithGoogleCredential("google-credential").catch(() => undefined)}
      >
        login-google
      </button>
      <button
        type="button"
        onClick={() => void signInWithPasskey("new@example.com").catch(() => undefined)}
      >
        login-passkey
      </button>
      <button type="button" onClick={() => void refreshSession()}>
        refresh
      </button>
      <button type="button" onClick={() => void signOut()}>
        logout
      </button>
      <output data-testid="user">{user?.email ?? "none"}</output>
      <output data-testid="token">{session?.accessToken ?? "none"}</output>
    </>
  );
}

function renderProvider() {
  return render(
    <AuthProvider>
      <Harness />
    </AuthProvider>,
  );
}

function resetWithoutPersistedSession() {
  localStorage.clear();
  useAuthStore.getState().clear();
}

const oldTokens = {
  accessToken: "old-access-token",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  sessionId: "old-session",
  onboardingRequired: false,
  nextRoute: null,
};

const newLogin = {
  accessToken: "new-access-token",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  sessionId: "new-session",
  onboardingRequired: false,
  nextRoute: null,
  user: { id: "new-user", email: "new@example.com", name: "New User", role: "tenant_owner" },
};

const otherLogin = {
  ...newLogin,
  accessToken: "other-access-token",
  sessionId: "other-session",
  user: { id: "other-user", email: "other@example.com", name: "Other User", role: "tenant_owner" },
};

describe("AuthProvider bootstrap race", () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.getState().clear();
    refreshMock.mockReset();
    meMock.mockReset();
    loginMock.mockReset();
    logoutMock.mockReset();
    googleMock.mockReset();
    passkeyMock.mockReset();
    localStorage.setItem("dz23.auth", JSON.stringify({ state: { sessionId: "old-session" } }));
    refreshMock.mockImplementation(({ sessionId }: { sessionId: string }) => {
      if (sessionId === "new-session") return Promise.resolve(newLogin);
      if (sessionId === "other-session") return Promise.resolve(otherLogin);
      return Promise.resolve(oldTokens);
    });
    meMock.mockImplementation((accessToken: string) =>
      Promise.resolve({
        user:
          accessToken === "other-access-token"
            ? otherLogin.user
            : accessToken === "new-access-token"
              ? newLogin.user
              : {
                  id: "old-user",
                  email: "old@example.com",
                  name: "Old User",
                  role: "tenant_owner",
                },
      }),
    );
    loginMock.mockImplementation(({ email }: { email: string }) =>
      Promise.resolve(email.startsWith("other") ? otherLogin : newLogin),
    );
    googleMock.mockResolvedValue(newLogin);
    passkeyMock.mockResolvedValue(newLogin);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useAuthStore.getState().clear();
  });

  it("does not let a late bootstrap success overwrite a manual login", async () => {
    let resolveRefresh!: (value: typeof oldTokens) => void;
    refreshMock.mockImplementation(({ sessionId }: { sessionId: string }) => {
      if (sessionId === "old-session") {
        return new Promise<typeof oldTokens>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return Promise.resolve(newLogin);
    });
    meMock.mockResolvedValue({ user: newLogin.user });

    renderProvider();
    await waitFor(() => expect(refreshMock).toHaveBeenCalledWith({ sessionId: "old-session" }));

    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    await waitFor(() => expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"));

    await act(async () => resolveRefresh(oldTokens));

    // O login manual já traz o usuário; o `/me` da sessão antiga não pode ser usado.
    expect(meMock).not.toHaveBeenCalledWith("old-access-token");
    expect(useAuthStore.getState().accessToken).toBe("new-access-token");
    expect(screen.getByTestId("user")).toHaveTextContent("new@example.com");
  });

  it("does not let a late bootstrap 401 clear a manual login", async () => {
    let rejectRefresh!: (reason: unknown) => void;
    refreshMock.mockImplementation(({ sessionId }: { sessionId: string }) => {
      if (sessionId === "old-session") {
        return new Promise<typeof oldTokens>((_, reject) => {
          rejectRefresh = reject;
        });
      }
      return Promise.resolve(newLogin);
    });
    meMock.mockResolvedValue({ user: newLogin.user });

    renderProvider();
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    await waitFor(() => expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"));

    await act(async () =>
      rejectRefresh(new ApiError({ code: "unauthorized", message: "expired" })),
    );

    expect(useAuthStore.getState().accessToken).toBe("new-access-token");
    expect(screen.getByTestId("user")).toHaveTextContent("new@example.com");
  });

  it("keeps the newest account when an older login resolves later", async () => {
    let resolveFirstLogin!: (value: typeof newLogin) => void;
    resetWithoutPersistedSession();
    loginMock.mockImplementation(({ email }: { email: string }) => {
      if (email.startsWith("new"))
        return new Promise<typeof newLogin>((resolve) => {
          resolveFirstLogin = resolve;
        });
      return Promise.resolve(otherLogin);
    });

    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    fireEvent.click(screen.getByRole("button", { name: "login-other" }));
    await waitFor(() =>
      expect(screen.getByTestId("token")).toHaveTextContent("other-access-token"),
    );

    await act(async () => resolveFirstLogin(newLogin));

    expect(useAuthStore.getState().accessToken).toBe("other-access-token");
    expect(screen.getByTestId("user")).toHaveTextContent("other@example.com");
  });

  it("does not start refresh while an interactive login is pending", async () => {
    let resolveLogin!: (value: typeof newLogin) => void;
    resetWithoutPersistedSession();
    loginMock.mockReturnValue(
      new Promise<typeof newLogin>((resolve) => {
        resolveLogin = resolve;
      }),
    );
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));

    expect(refreshMock).not.toHaveBeenCalled();
    await act(async () => resolveLogin(newLogin));
    await waitFor(() => expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"));
  });

  it.each([
    ["Google", "login-google", googleMock],
    ["passkey", "login-passkey", passkeyMock],
  ])(
    "does not start refresh while %s login is pending",
    async (_label, buttonName, loginMethod) => {
      let resolveLogin!: (value: typeof newLogin) => void;
      resetWithoutPersistedSession();
      loginMethod.mockReturnValue(
        new Promise<typeof newLogin>((resolve) => {
          resolveLogin = resolve;
        }),
      );
      renderProvider();

      fireEvent.click(screen.getByRole("button", { name: buttonName }));
      fireEvent.click(screen.getByRole("button", { name: "refresh" }));

      expect(refreshMock).not.toHaveBeenCalled();
      await act(async () => resolveLogin(newLogin));
      await waitFor(() =>
        expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"),
      );
    },
  );

  it.each([
    ["Google", "login-google", googleMock],
    ["passkey", "login-passkey", passkeyMock],
  ])(
    "does not let a late %s login overwrite a newer password login",
    async (_label, buttonName, loginMethod) => {
      let resolveProvider!: (value: typeof newLogin) => void;
      resetWithoutPersistedSession();
      loginMethod.mockReturnValue(
        new Promise<typeof newLogin>((resolve) => {
          resolveProvider = resolve;
        }),
      );
      renderProvider();

      fireEvent.click(screen.getByRole("button", { name: buttonName }));
      fireEvent.click(screen.getByRole("button", { name: "login-other" }));
      await waitFor(() =>
        expect(screen.getByTestId("token")).toHaveTextContent("other-access-token"),
      );

      await act(async () => resolveProvider(newLogin));

      expect(useAuthStore.getState().accessToken).toBe("other-access-token");
      expect(screen.getByTestId("user")).toHaveTextContent("other@example.com");
    },
  );

  it.each([
    ["Google", "login-google", googleMock],
    ["passkey", "login-passkey", passkeyMock],
  ])(
    "does not let a late %s login restore a session after logout",
    async (_label, buttonName, loginMethod) => {
      let resolveProvider!: (value: typeof newLogin) => void;
      resetWithoutPersistedSession();
      loginMethod.mockReturnValue(
        new Promise<typeof newLogin>((resolve) => {
          resolveProvider = resolve;
        }),
      );
      renderProvider();

      fireEvent.click(screen.getByRole("button", { name: buttonName }));
      fireEvent.click(screen.getByRole("button", { name: "logout" }));
      await act(async () => resolveProvider(newLogin));

      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(screen.getByTestId("user")).toHaveTextContent("none");
    },
  );

  it("does not let a late logout clear a newer login", async () => {
    let resolveLogout!: () => void;
    resetWithoutPersistedSession();
    logoutMock.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveLogout = resolve;
      }),
    );

    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    await waitFor(() => expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"));

    fireEvent.click(screen.getByRole("button", { name: "logout" }));
    fireEvent.click(screen.getByRole("button", { name: "login-other" }));
    await waitFor(() =>
      expect(screen.getByTestId("token")).toHaveTextContent("other-access-token"),
    );

    await act(async () => resolveLogout());

    expect(useAuthStore.getState().accessToken).toBe("other-access-token");
    expect(screen.getByTestId("user")).toHaveTextContent("other@example.com");
  });

  it("does not let a late refresh success overwrite a newer login", async () => {
    let resolveRefresh!: (value: typeof oldTokens) => void;
    resetWithoutPersistedSession();
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    await waitFor(() => expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"));

    refreshMock.mockImplementation(({ sessionId }: { sessionId: string }) => {
      if (sessionId === "other-session") return Promise.resolve(otherLogin);
      return new Promise<typeof oldTokens>((resolve) => {
        resolveRefresh = resolve;
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "login-other" }));
    await waitFor(() =>
      expect(screen.getByTestId("token")).toHaveTextContent("other-access-token"),
    );

    await act(async () => resolveRefresh(oldTokens));

    expect(useAuthStore.getState().accessToken).toBe("other-access-token");
    expect(screen.getByTestId("user")).toHaveTextContent("other@example.com");
  });

  it("does not let a late refresh 401 clear a newer login", async () => {
    let rejectRefresh!: (reason: unknown) => void;
    resetWithoutPersistedSession();
    renderProvider();
    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    await waitFor(() => expect(screen.getByTestId("token")).toHaveTextContent("new-access-token"));

    refreshMock.mockImplementation(({ sessionId }: { sessionId: string }) => {
      if (sessionId === "other-session") return Promise.resolve(otherLogin);
      return new Promise<typeof oldTokens>((_, reject) => {
        rejectRefresh = reject;
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "login-other" }));
    await waitFor(() =>
      expect(screen.getByTestId("token")).toHaveTextContent("other-access-token"),
    );

    await act(async () =>
      rejectRefresh(new ApiError({ code: "unauthorized", message: "expired" })),
    );

    expect(useAuthStore.getState().accessToken).toBe("other-access-token");
    expect(screen.getByTestId("user")).toHaveTextContent("other@example.com");
  });

  it("F2-FIX14: refresh com 429 (rate_limited) não limpa a sessão nem desloga; devolve o erro para a tela", async () => {
    let refreshNow: (() => Promise<unknown>) | null = null;
    function RefreshProbe() {
      const { refreshSession, user } = useAuth();
      refreshNow = refreshSession;
      return <output data-testid="probe-user">{user?.email ?? "none"}</output>;
    }
    resetWithoutPersistedSession();
    render(
      <AuthProvider>
        <Harness />
        <RefreshProbe />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "login-new" }));
    await waitFor(() => expect(screen.getByTestId("probe-user")).toHaveTextContent("new@example.com"));
    refreshMock.mockRejectedValue(new ApiError({ code: "rate_limited", httpStatus: 429, message: "Muitas requisições." }));
    let failure: unknown = null;
    await act(async () => {
      failure = await refreshNow!().then(() => null, (error: unknown) => error);
    });
    expect(failure).toMatchObject({ code: "rate_limited" });
    expect(screen.getByTestId("probe-user")).toHaveTextContent("new@example.com");
    expect(useAuthStore.getState().accessToken).toBe("new-access-token");
    expect(useAuthStore.getState().sessionId).toBe("new-session");
  });
});
