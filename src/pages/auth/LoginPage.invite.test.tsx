import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginPage } from "./LoginPage";
import { useAuth } from "@/hooks/useAuth";
import { AuthApiClient } from "@/services/auth/auth-api-client";
import { useAuthStore } from "@/stores/authStore";
import { fakeServer } from "@/test/fake-account-server";

vi.mock("@simplewebauthn/browser", () => ({ browserSupportsWebAuthn: () => true, startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: vi.fn() }));

const EMAIL = "convidada@exemplo.com.br";
const INVITE = { name: "Criar chave de acesso" };

/** Entrar de verdade muda a sessão: o contexto falso faz o mesmo. */
function authFake() {
  let signedIn = false;
  vi.mocked(useAuth).mockImplementation(() => ({
    loading: false,
    isAuthenticated: signedIn,
    signIn: async (email: string) => {
      signedIn = true;
      useAuthStore.setState({ user: { id: "u1", email, name: "Pessoa" } as never });
    },
  }) as unknown as ReturnType<typeof useAuth>);
}

async function enter(state: unknown) {
  render(
    <MemoryRouter initialEntries={[{ pathname: "/auth/login", state }]}>
      <Routes>
        <Route path="/auth/login" element={<LoginPage />} />
        <Route path="/dashboard" element={<p>Início</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("E-mail"), EMAIL);
  await user.type(screen.getByLabelText("Senha"), "senha-escolhida-agora");
  await user.click(screen.getByRole("button", { name: "Entrar" }));
  return user;
}

beforeEach(() => {
  useAuthStore.getState().clear();
  authFake();
  vi.spyOn(AuthApiClient, "googleConfig").mockResolvedValue({ enabled: false, clientId: null } as never);
});
afterEach(() => vi.unstubAllGlobals());

describe("convite da chave de acesso na entrada", () => {
  it("conta criada com senha pelo convite: explica a falta do e-mail, envia o link e não oferece botão que falha", async () => {
    const server = fakeServer({ "POST /api/auth/password/reset/request": { data: {} } });
    const user = await enter({ newAccount: { email: EMAIL, needsEmailProof: true } });
    expect(await screen.findByRole("heading", INVITE)).toBeInTheDocument();
    expect(screen.queryByRole("button", INVITE)).not.toBeInTheDocument();
    expect(document.body).toHaveTextContent(/falta confirmar que este e-mail é seu.*defina a senha de novo/);
    await user.click(screen.getByRole("button", { name: "Receber o link no e-mail" }));
    expect(await screen.findByText(/o link chega em instantes/)).toBeInTheDocument();
    expect(server.sent("POST /api/auth/password/reset/request")[0]!.body).toEqual({ email: EMAIL });
    await user.click(screen.getByRole("button", { name: "Agora não" }));
    expect(await screen.findByText("Início")).toBeInTheDocument();
  });

  it("conta com o e-mail já comprovado (Google): convite normal", async () => {
    await enter({ newAccount: { email: EMAIL, needsEmailProof: false } });
    expect(await screen.findByRole("button", INVITE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Agora não" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Receber o link no e-mail" })).not.toBeInTheDocument();
  });

  it("quem já tinha conta entra sem convite", async () => {
    await enter(null);
    expect(await screen.findByText("Início")).toBeInTheDocument();
  });

  it("outra conta entrando na mesma tela não recebe o convite", async () => {
    await enter({ newAccount: { email: "outra@exemplo.com.br", needsEmailProof: false } });
    expect(await screen.findByText("Início")).toBeInTheDocument();
  });

  it("volta de quem comprovou o e-mail: oferece uma vez", async () => {
    localStorage.setItem("dz23.access-key.after-proof", EMAIL);
    const user = await enter({ passwordReset: true });
    await user.click(await screen.findByRole("button", { name: "Agora não" }));
    expect(await screen.findByText("Início")).toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem("dz23.access-key.after-proof")).toBeNull());
  });
});
