import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { AuthContext, type AuthContextValue } from "@/contexts/auth-context";
import { ApiError } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { TotpRequiredError } from "@/services/auth/totp-api-client";
import { expectNoAxeViolations } from "@/test/axe";
import { LoginPage } from "./LoginPage";

/*
 * F1-E3: passo extra do login para quem tem verificação em duas etapas. A senha certa não
 * entra direto: a tela pede o código do aplicativo (ou um de recuperação) e só então segue.
 */

const { googleConfigMock, toastError, toastSuccess } = vi.hoisted(() => ({
  googleConfigMock: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/services/auth/auth-api-client", () => ({
  AuthApiClient: { googleConfig: googleConfigMock },
}));
const { mountGoogleMock } = vi.hoisted(() => ({ mountGoogleMock: vi.fn() }));
vi.mock("@/services/auth/google-identity-client", () => ({
  mountGoogleSignInButton: mountGoogleMock,
}));
vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess } }));

const user = { id: "u1", name: "Dono", email: "dono@empresa.com.br", role: "admin", permissions: [] } as unknown as Awaited<ReturnType<AuthContextValue["signIn"]>>;

function baseAuth(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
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
    ...overrides,
  };
}

function renderLogin(auth: AuthContextValue) {
  render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={["/auth/login"]}>
        <Routes>
          <Route path="/auth/login" element={<LoginPage />} />
          <Route path="/dashboard" element={<div>dashboard autenticado</div>} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

function totpError(serverCode: string, httpStatus: number) {
  return new ApiError({ code: "server", message: "x", httpStatus, details: { serverCode } });
}

async function submitPassword() {
  const actor = userEvent.setup();
  await actor.type(screen.getByLabelText("E-mail"), "dono@empresa.com.br");
  await actor.type(screen.getByLabelText("Senha"), "senha-de-teste");
  await actor.click(screen.getByRole("button", { name: "Entrar" }));
  return actor;
}

describe("LoginPage: verificação em duas etapas", () => {
  beforeEach(() => {
    googleConfigMock.mockReset().mockResolvedValue({ enabled: false });
    mountGoogleMock.mockReset().mockResolvedValue(undefined);
    toastError.mockReset();
    toastSuccess.mockReset();
  });

  afterEach(() => {
    act(() => useAuthStore.getState().clear());
  });

  it("senha certa de quem tem 2FA pede o código e envia o desafio com o código digitado", async () => {
    const signIn = vi.fn().mockRejectedValue(new TotpRequiredError({ status: "totp_required", challengeId: "u1.desafio", expiresAt: "2099-01-01T00:00:00.000Z" }));
    const signInWithTotp = vi.fn().mockResolvedValue(user);
    renderLogin(baseAuth({ signIn, signInWithTotp }));

    const actor = await submitPassword();
    const codeInput = await screen.findByLabelText("Código de verificação");
    expect(codeInput).toHaveAttribute("autocomplete", "one-time-code");
    expect(codeInput).toHaveFocus();
    expect(screen.queryByLabelText("Senha")).not.toBeInTheDocument();
    expect(toastError).not.toHaveBeenCalled();

    await actor.type(codeInput, "287082");
    await actor.click(screen.getByRole("button", { name: "Confirmar código" }));

    await waitFor(() => expect(signInWithTotp).toHaveBeenCalledWith("u1.desafio", "287082"));
    expect(await screen.findByText("dashboard autenticado")).toBeInTheDocument();
  });

  it("código errado mantém o passo do código e mostra a mensagem com a próxima ação", async () => {
    const signIn = vi.fn().mockRejectedValue(new TotpRequiredError({ status: "totp_required", challengeId: "u1.desafio", expiresAt: "2099-01-01T00:00:00.000Z" }));
    const signInWithTotp = vi.fn().mockRejectedValue(totpError("TOTP_CODE_INVALID", 400));
    renderLogin(baseAuth({ signIn, signInWithTotp }));

    const actor = await submitPassword();
    await actor.type(await screen.findByLabelText("Código de verificação"), "000000");
    await actor.click(screen.getByRole("button", { name: "Confirmar código" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Código incorreto");
    const codeInput = screen.getByLabelText("Código de verificação");
    expect(codeInput).toHaveAttribute("aria-invalid", "true");
    await expectNoAxeViolations(document.body);
  });

  it("desafio expirado volta para a senha", async () => {
    const signIn = vi.fn().mockRejectedValue(new TotpRequiredError({ status: "totp_required", challengeId: "u1.desafio", expiresAt: "2099-01-01T00:00:00.000Z" }));
    const signInWithTotp = vi.fn().mockRejectedValue(totpError("TOTP_CHALLENGE_INVALID", 401));
    renderLogin(baseAuth({ signIn, signInWithTotp }));

    const actor = await submitPassword();
    await actor.type(await screen.findByLabelText("Código de verificação"), "123456");
    await actor.click(screen.getByRole("button", { name: "Confirmar código" }));

    expect(await screen.findByLabelText("Senha")).toBeInTheDocument();
    expect(screen.queryByLabelText("Código de verificação")).not.toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Entre com sua senha de novo"));
  });

  it("aceita código de recuperação", async () => {
    const signIn = vi.fn().mockRejectedValue(new TotpRequiredError({ status: "totp_required", challengeId: "u1.desafio", expiresAt: "2099-01-01T00:00:00.000Z" }));
    const signInWithTotp = vi.fn().mockResolvedValue(user);
    renderLogin(baseAuth({ signIn, signInWithTotp }));

    const actor = await submitPassword();
    const codeInput = await screen.findByLabelText("Código de verificação");
    expect(screen.getByText(/código de recuperação/i)).toBeInTheDocument();
    await actor.type(codeInput, "ab3de-fg7hk");
    await actor.click(screen.getByRole("button", { name: "Confirmar código" }));
    await waitFor(() => expect(signInWithTotp).toHaveBeenCalledWith("u1.desafio", "ab3de-fg7hk"));
  });

  it("Voltar descarta o desafio e mostra a senha de novo", async () => {
    const signIn = vi.fn().mockRejectedValue(new TotpRequiredError({ status: "totp_required", challengeId: "u1.desafio", expiresAt: "2099-01-01T00:00:00.000Z" }));
    renderLogin(baseAuth({ signIn }));

    const actor = await submitPassword();
    await screen.findByLabelText("Código de verificação");
    await actor.click(screen.getByRole("button", { name: "Voltar" }));
    expect(screen.getByLabelText("Senha")).toBeInTheDocument();
  });

  it("FIX1: Voltar do passo do 2FA remonta o botão do Google na tela de senha", async () => {
    googleConfigMock.mockResolvedValue({ enabled: true, clientId: "cliente-google-teste" });
    mountGoogleMock.mockImplementation(async (container: HTMLElement) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Entrar com Google";
      container.replaceChildren(button);
    });
    const signIn = vi.fn().mockRejectedValue(new TotpRequiredError({ status: "totp_required", challengeId: "u1.desafio", expiresAt: "2099-01-01T00:00:00.000Z" }));
    renderLogin(baseAuth({ signIn }));

    expect(await screen.findByRole("button", { name: "Entrar com Google" })).toBeInTheDocument();
    const actor = await submitPassword();
    await screen.findByLabelText("Código de verificação");
    expect(screen.queryByRole("button", { name: "Entrar com Google" })).not.toBeInTheDocument();

    await actor.click(screen.getByRole("button", { name: "Voltar" }));
    expect(screen.getByLabelText("Senha")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Entrar com Google" })).toBeInTheDocument();
    expect(mountGoogleMock).toHaveBeenCalledTimes(2);
  });
});
