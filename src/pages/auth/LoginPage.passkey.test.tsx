import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginPage } from "./LoginPage";
import type { PasskeyStep } from "@/contexts/auth-context";
import { useAuth } from "@/hooks/useAuth";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { AuthApiClient } from "@/services/auth/auth-api-client";
import { fakeServer, type FakeReply } from "@/test/fake-account-server";

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: vi.fn(() => true),
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: vi.fn() }));

const OPTIONS = "POST /api/auth/passkeys/authentication/options";
const VERIFY = "POST /api/auth/passkeys/authentication/verify";
const FIRST_OPTIONS = "POST /api/auth/passkeys/authentication/password-first/options";
const FIRST_VERIFY = "POST /api/auth/passkeys/authentication/password-first/verify";
const LOGGED: FakeReply = { data: { accessToken: "a", user: { id: "u1" } } };
const signInWithTotp = vi.fn(async () => ({}));
const entered = vi.fn();

/** O contexto chama o cliente de verdade: a tela é testada contra as respostas do contrato. */
function authFake() {
  return {
    loading: false,
    isAuthenticated: false,
    signIn: vi.fn(),
    signInWithTotp,
    signInWithGoogleCredential: vi.fn(),
    signInWithPasskey: async (email: string) => entered(await PasskeyApiClient.login(email)),
    signInWithPasskeyStep: async (step: PasskeyStep) => {
      if (step.kind === "tenant") return entered(await PasskeyApiClient.chooseTenant(step.challengeId, step.tenantSlug));
      if (step.kind === "password") return entered(await PasskeyApiClient.confirmPassword(step.challengeId, step.password));
      return entered(await PasskeyApiClient.loginAfterPassword(step));
    },
  } as unknown as ReturnType<typeof useAuth>;
}

async function enterWithKey(user: ReturnType<typeof userEvent.setup>) {
  render(<MemoryRouter><LoginPage /></MemoryRouter>);
  await user.type(screen.getByLabelText("E-mail"), "pessoa@exemplo.com.br");
  await user.click(screen.getByRole("button", { name: "Entrar com chave de acesso" }));
}

beforeEach(() => {
  entered.mockClear();
  signInWithTotp.mockClear();
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(true);
  vi.mocked(startAuthentication).mockReset().mockResolvedValue({ id: "credencial" } as never);
  vi.mocked(useAuth).mockReturnValue(authFake());
  vi.spyOn(AuthApiClient, "googleConfig").mockResolvedValue({ enabled: false, clientId: null } as never);
});
afterEach(() => vi.unstubAllGlobals());

describe("entrada com chave de acesso", () => {
  it("entra direto, com a senha sempre à vista", async () => {
    fakeServer({ [OPTIONS]: { data: { challenge: "c" } }, [VERIFY]: LOGGED });
    await enterWithKey(userEvent.setup());
    await waitFor(() => expect(entered).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Senha")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/passkey|webauthn/i);
  });

  it("pede o segundo fator e, se a pessoa quiser, a senha", async () => {
    fakeServer({
      [OPTIONS]: { data: { challenge: "c" } },
      [VERIFY]: { data: { status: "totp_required", challengeId: "d1", methods: ["totp", "recovery_code", "password"] } },
    });
    const user = userEvent.setup();
    await enterWithKey(user);
    await user.type(await screen.findByLabelText("Código de verificação"), "123456");
    expect(screen.getByRole("button", { name: "Usar minha senha" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirmar código" }));
    await waitFor(() => expect(signInWithTotp).toHaveBeenCalledWith("d1", "123456"));
  });

  it("sem aplicativo autenticador ligado, pede o código de recuperação com essas palavras", async () => {
    fakeServer({
      [OPTIONS]: { data: { challenge: "c" } },
      [VERIFY]: { data: { status: "totp_required", challengeId: "d3", methods: ["recovery_code", "password"] } },
    });
    const user = userEvent.setup();
    await enterWithKey(user);
    expect(await screen.findByLabelText("Código de recuperação")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/aplicativo autenticador|liguei esta verificação/);
    expect(screen.getByRole("button", { name: "Usar minha senha" })).toBeInTheDocument();
  });

  it("pede a senha, mostra as tentativas que restam e entra no mesmo pedido", async () => {
    const server = fakeServer({
      [OPTIONS]: { data: { challenge: "c" } },
      [VERIFY]: { data: { status: "password_required", challengeId: "d2", methods: ["password"] } },
      "POST /api/auth/passkeys/authentication/password": [
        { status: 400, code: "AUTH_PASSWORD_CURRENT_INVALID", details: { remainingAttempts: 4 } },
        LOGGED,
      ],
    });
    const user = userEvent.setup();
    await enterWithKey(user);
    expect(await screen.findByRole("heading", { name: "Falta a sua senha" })).toBeInTheDocument();
    expect(screen.getByLabelText("Senha")).toHaveFocus();
    await user.type(screen.getByLabelText("Senha"), "errada");
    await user.click(screen.getByRole("button", { name: "Entrar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Tentativas restantes: 4");
    await user.type(screen.getByLabelText("Senha"), "certa-mesmo");
    await user.click(screen.getByRole("button", { name: "Entrar" }));
    await waitFor(() => expect(entered).toHaveBeenCalledOnce());
    expect(server.sent("POST /api/auth/passkeys/authentication/password")[1]!.body).toEqual({ challengeId: "d2", password: "certa-mesmo" });
    expect(startAuthentication).toHaveBeenCalledOnce();
  });

  it("escolhe a empresa sem pedir a chave de novo", async () => {
    const server = fakeServer({
      [OPTIONS]: { data: { challenge: "c" } },
      [VERIFY]: {
        status: 409,
        code: "LOGIN_TENANT_SELECTION_REQUIRED",
        details: { challengeId: "d3", tenants: [{ id: "1", slug: "loja-a", name: "Loja A" }, { id: "2", slug: "loja-b", name: "Loja B" }] },
      },
      "POST /api/auth/passkeys/authentication/tenant": LOGGED,
    });
    const user = userEvent.setup();
    await enterWithKey(user);
    await user.click(await screen.findByRole("button", { name: "Loja B" }));
    await waitFor(() => expect(entered).toHaveBeenCalledOnce());
    expect(server.sent("POST /api/auth/passkeys/authentication/tenant")[0]!.body).toEqual({ challengeId: "d3", tenantSlug: "loja-b" });
    expect(startAuthentication).toHaveBeenCalledOnce();
  });

  it.each([
    ["navegador sem suporte", () => vi.mocked(browserSupportsWebAuthn).mockReturnValue(false), undefined, /não tem suporte a chave de acesso.*senha/],
    ["pessoa cancelou", () => vi.mocked(startAuthentication).mockRejectedValue(Object.assign(new Error("x"), { name: "NotAllowedError" })), undefined, /cancelou ou o prazo acabou.*não tem digital, rosto nem PIN, digite a senha e toque em Entrar com senha e chave de acesso/],
    ["prazo vencido", () => undefined, { status: 400, code: "PASSKEY_CHALLENGE_INVALID" }, /prazo desta tentativa acabou/],
    ["chave sem verificação e conta sem senha", () => undefined, { status: 403, code: "PASSKEY_VERIFICATION_REQUIRED" }, /Entre com o Google/],
  ])("%s: mensagem clara e volta à senha", async (_name, arrange, reply, message) => {
    arrange();
    fakeServer({ [OPTIONS]: { data: { challenge: "c" } }, [VERIFY]: (reply as FakeReply) ?? LOGGED });
    await enterWithKey(userEvent.setup());
    expect(await screen.findByRole("alert")).toHaveTextContent(message as RegExp);
    await waitFor(() => expect(screen.getByLabelText("Senha")).toHaveFocus());
    expect(entered).not.toHaveBeenCalled();
  });

  describe("a senha primeiro, para a chave sem digital, rosto nem PIN", () => {
    const asked: FakeReply = { data: { challengeId: "d9", expiresAt: "2026-12-27T12:00:00.000Z", options: { challenge: "c", allowCredentials: [{ id: "minha", type: "public-key" }] } } };
    const button = () => screen.getByRole("button", { name: "Entrar com senha e chave de acesso" });
    async function open(password = "certa-mesmo") {
      const user = userEvent.setup();
      render(<MemoryRouter><LoginPage /></MemoryRouter>);
      await user.type(screen.getByLabelText("E-mail"), "Pessoa@exemplo.com.br");
      if (password) await user.type(screen.getByLabelText("Senha"), password);
      await user.click(button());
      return user;
    }

    it("explica para quem é e, com a senha certa, pede a chave da lista que o servidor devolveu", async () => {
      const server = fakeServer({ [FIRST_OPTIONS]: asked, [FIRST_VERIFY]: LOGGED });
      await open();
      await waitFor(() => expect(entered).toHaveBeenCalledOnce());
      expect(button()).toHaveAccessibleDescription(/não tem digital, rosto nem PIN.*Digite o e-mail e a senha/);
      expect(server.sent(FIRST_OPTIONS)[0]!.body).toEqual({ email: "pessoa@exemplo.com.br", password: "certa-mesmo" });
      expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: (asked as { data: { options: unknown } }).data.options });
      expect(server.sent(FIRST_VERIFY)[0]!.body).toEqual({ challengeId: "d9", response: { id: "credencial" } });
    });

    it("sem a senha digitada, diz o que falta e não pede nada ao servidor", async () => {
      const server = fakeServer({ [FIRST_OPTIONS]: asked });
      await open("");
      expect(await screen.findByRole("alert")).toHaveTextContent("Digite o e-mail e a senha e toque em Entrar com senha e chave de acesso.");
      await waitFor(() => expect(screen.getByLabelText("Senha")).toHaveFocus());
      expect(server.sent(FIRST_OPTIONS)).toHaveLength(0);
    });

    it("com mais de uma empresa, a escolha continua pela senha e pela chave", async () => {
      const server = fakeServer({
        [FIRST_OPTIONS]: [
          { status: 409, code: "LOGIN_TENANT_SELECTION_REQUIRED", details: { tenants: [{ id: "1", slug: "loja-a", name: "Loja A" }, { id: "2", slug: "loja-b", name: "Loja B" }] } },
          asked,
        ],
        [FIRST_VERIFY]: LOGGED,
      });
      const user = await open();
      await user.click(await screen.findByRole("button", { name: "Loja B" }));
      await waitFor(() => expect(entered).toHaveBeenCalledOnce());
      expect(server.sent(FIRST_OPTIONS)[1]!.body).toMatchObject({ tenantSlug: "loja-b", password: "certa-mesmo" });
      expect(startAuthentication).toHaveBeenCalledOnce();
    });

    it.each([
      ["senha errada", { status: 401, code: "LOGIN_PASSWORD_INVALID" }, false, /E-mail ou senha inválidos/],
      ["conta sem chave", { status: 404, code: "PASSKEY_NOT_FOUND" }, false, /não tem chave de acesso ativa. Entre só com a senha/],
      ["pessoa cancelou a chave", asked, true, /Tente de novo com a chave por perto, ou entre só com a senha/],
    ])("%s: diz o motivo e a senha continua à vista", async (_name, reply, cancels, message) => {
      if (cancels) vi.mocked(startAuthentication).mockRejectedValue(Object.assign(new Error("x"), { name: "NotAllowedError" }));
      fakeServer({ [FIRST_OPTIONS]: reply as FakeReply });
      await open();
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(screen.getByLabelText("Senha")).toBeInTheDocument();
      expect(entered).not.toHaveBeenCalled();
    });
  });

  it("tem o caminho Perdi meu aparelho", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><LoginPage /></MemoryRouter>);
    await user.click(screen.getByRole("button", { name: "Perdi meu aparelho" }));
    const region = screen.getByRole("region", { name: "Perdi meu aparelho" });
    expect(region).toHaveTextContent(/código de recuperação/);
    expect(screen.getByRole("link", { name: "Esqueci minha senha" })).toHaveAttribute("href", "/auth/forgot");
  });
});
