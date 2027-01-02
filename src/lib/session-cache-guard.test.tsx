import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "sonner";
import { AuthProvider } from "@/contexts/AuthContext";
import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/authStore";
import { ApiError } from "@/lib/http/ApiError";
import { apiRequest } from "@/lib/api";
import { setRefreshHandler } from "@/lib/http/authBridge";
import { loadDraft, saveDraft } from "@/features/drafts/draft-storage";
import { enterDrafts } from "@/features/drafts/draft-test-utils";
import { queryClient } from "@/lib/query-client";
// F02-FIX4 item 1: o guarda é ligado pelo AppProviders, como no app de verdade.
import "@/providers/AppProviders";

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

vi.mock("@/services/auth/passkey-api-client", () => ({
  PasskeyApiClient: { login: vi.fn() },
}));

const loginA = {
  accessToken: "token-a",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  sessionId: "session-a",
  onboardingRequired: false,
  nextRoute: null,
  user: { id: "user-a", email: "a@empresa.test", name: "Pessoa A", role: "tenant_owner" },
};

const loginB = {
  ...loginA,
  accessToken: "token-b",
  sessionId: "session-b",
  user: { id: "user-b", email: "b@empresa.test", name: "Pessoa B", role: "tenant_member" },
};

const LIST_KEY = ["clients", "list", "company-1"] as const;

function Harness() {
  const { signIn, signOut, refreshSession, user } = useAuth();
  return (
    <>
      <button type="button" onClick={() => void signIn("a@empresa.test", "senha")}>entrar-a</button>
      <button type="button" onClick={() => void signIn("b@empresa.test", "senha")}>entrar-b</button>
      <button type="button" onClick={() => void signOut()}>sair</button>
      <button type="button" onClick={() => void refreshSession().catch(() => undefined)}>renovar</button>
      <output data-testid="user">{user?.email ?? "none"}</output>
    </>
  );
}

/** O usuário A carrega uma lista (e deixa uma mutação no cache), como faria uma tela real. */
async function loadListAsUserA() {
  await queryClient.fetchQuery({ queryKey: LIST_KEY, queryFn: async () => [{ id: "cliente-do-a" }] });
  queryClient.getMutationCache().build(queryClient, {
    mutationKey: ["clients", "update"],
    mutationFn: async () => "ok",
  });
  expect(queryClient.getQueryData(LIST_KEY)).toEqual([{ id: "cliente-do-a" }]);
  expect(queryClient.getMutationCache().getAll()).toHaveLength(1);
}

function expectCacheEmpty() {
  expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  expect(queryClient.getQueryData(LIST_KEY)).toBeUndefined();
}

describe("F02-FIX4 item 1 — fim de sessão esvazia o cache do React Query", () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.getState().clear();
    queryClient.clear();
    refreshMock.mockReset();
    meMock.mockReset();
    loginMock.mockReset();
    logoutMock.mockReset();
    logoutMock.mockResolvedValue(undefined);
    refreshMock.mockImplementation(({ sessionId }: { sessionId: string }) =>
      Promise.resolve(sessionId === "session-b" ? loginB : loginA),
    );
    loginMock.mockImplementation((input: { email: string }) =>
      Promise.resolve(input.email === "b@empresa.test" ? loginB : loginA),
    );
    meMock.mockImplementation((accessToken: string) =>
      Promise.resolve({ user: accessToken === "token-b" ? loginB.user : loginA.user }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setRefreshHandler(null);
    queryClient.clear();
  });

  it("sair: a lista do usuário A some antes de o usuário B entrar", async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "entrar-a" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("a@empresa.test"));
    await loadListAsUserA();

    fireEvent.click(screen.getByRole("button", { name: "sair" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("none"));
    expectCacheEmpty();

    fireEvent.click(screen.getByRole("button", { name: "entrar-b" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("b@empresa.test"));
    expect(queryClient.getQueryData(LIST_KEY)).toBeUndefined();
  });

  it("renovação recusada com 401: o cache do usuário A some", async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "entrar-a" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("a@empresa.test"));
    await loadListAsUserA();

    refreshMock.mockRejectedValue(new ApiError({ code: "unauthorized", message: "expirada", httpStatus: 401 }));
    fireEvent.click(screen.getByRole("button", { name: "renovar" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("none"));
    expectCacheEmpty();
  });

  it("401 de uma chamada da API que a renovação não resolve: o cache some", async () => {
    useAuthStore.getState().setSession({ ...loginA, user: { ...loginA.user, role: "admin", permissions: [] }, tenant: null, companies: [], permissions: [], effectiveRole: "admin" });
    await loadListAsUserA();
    setRefreshHandler(async () => null);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: { code: "unauthorized", message: "Sessão expirada" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(apiRequest("/api/clients", { retry: false })).rejects.toMatchObject({ code: "unauthorized" });
    expectCacheEmpty();
  });

  it("troca de usuário sem sair: cache e rascunhos do usuário A somem", async () => {
    const userA = { id: "user-a", name: "Pessoa A", email: "a@empresa.test", role: "admin" as const, permissions: [] };
    const userB = { ...userA, id: "user-b", name: "Pessoa B", email: "b@empresa.test" };
    useAuthStore.getState().setSession({ accessToken: "token-a", sessionId: "session-a", user: userA, tenant: null, companies: [], permissions: [], effectiveRole: "admin" });
    await loadListAsUserA();
    const draftScope = { tenantId: "ws-1", companyId: "company-1", userId: "user-a" };
    await enterDrafts(draftScope);
    saveDraft(draftScope, "cliente-novo", { nome: "rascunho do A" });
    expect(loadDraft(draftScope, "cliente-novo")).not.toBeNull();

    act(() => {
      useAuthStore.getState().setSession({ accessToken: "token-b", sessionId: "session-b", user: userB });
    });

    expectCacheEmpty();
    expect(loadDraft(draftScope, "cliente-novo")).toBeNull();
  });

  it("renovar o token da mesma pessoa não mexe no cache", async () => {
    const userA = { id: "user-a", name: "Pessoa A", email: "a@empresa.test", role: "admin" as const, permissions: [] };
    useAuthStore.getState().setSession({ accessToken: "token-a", sessionId: "session-a", user: userA, tenant: null, companies: [], permissions: [], effectiveRole: "admin" });
    await loadListAsUserA();

    useAuthStore.getState().setTokens({ accessToken: "token-a2", sessionId: "session-a2" });
    useAuthStore.getState().setSession({ user: { ...userA, name: "Pessoa A (nome novo)" } });

    expect(queryClient.getQueryData(LIST_KEY)).toEqual([{ id: "cliente-do-a" }]);
  });

  const draftOfA = { tenantId: "tenant-1", companyId: "company-1", userId: "user-a" };

  async function endSessionOfA() {
    render(
      <AuthProvider>
        <Harness />
        <Toaster />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "entrar-a" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("a@empresa.test"));
    await enterDrafts(draftOfA);
    saveDraft(draftOfA, "conta:nova", { description: "Conta em digitação" });
    refreshMock.mockRejectedValueOnce(new ApiError({ code: "unauthorized", message: "encerrada", httpStatus: 401 }));
    fireEvent.click(screen.getByRole("button", { name: "renovar" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("none"));
  }

  it("SEG-13: sessão encerrada pelo servidor avisa que o preenchimento ficou guardado, e a mesma pessoa o encontra ao voltar", async () => {
    await endSessionOfA();
    expect(await screen.findByText("Guardamos o que você estava preenchendo")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "entrar-a" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("a@empresa.test"));
    await enterDrafts(draftOfA);
    expect(loadDraft(draftOfA, "conta:nova")?.values).toEqual({ description: "Conta em digitação" });
  });

  it("SEG-13: outra pessoa que entra no mesmo navegador não encontra o preenchimento da anterior", async () => {
    await endSessionOfA();
    fireEvent.click(screen.getByRole("button", { name: "entrar-b" }));
    await waitFor(() => expect(screen.getByTestId("user")).toHaveTextContent("b@empresa.test"));
    expect(Object.keys(localStorage).filter((key) => key.startsWith("dz23:draft:"))).toEqual([]);
  });

  it("SEG-13: quem sai em outra aba não deixa rascunho nesta", async () => {
    await enterDrafts(draftOfA);
    saveDraft(draftOfA, "conta:nova", { description: "Conta em digitação" });
    window.dispatchEvent(new StorageEvent("storage", { key: "dz23.saida", newValue: "1" }));
    expect(loadDraft(draftOfA, "conta:nova")).toBeNull();
  });
});
