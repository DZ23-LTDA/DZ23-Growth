import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ProtectedRoute } from "@/components/common/ProtectedRoute";
import { AuthContext, type AuthContextValue } from "@/contexts/auth-context";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer, stepUpRequired, tokens, type FakeReply } from "@/test/fake-account-server";
import type { SecondFactorState } from "@/types/auth";

import { StepUpDialog } from "./StepUpDialog";

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: vi.fn(async () => ({ id: "credencial" })),
  startRegistration: vi.fn(async () => ({ id: "credencial-nova" })),
}));

const signOut = vi.fn();
const codes = Array.from({ length: 10 }, (_, index) => `codigo-${index}`);
const me = (status: SecondFactorState["status"]): FakeReply => ({ data: { user: { id: "u1", email: "ana@example.com" }, secondFactor: { required: true, status, dueAt: "2026-12-30T12:00:00.000Z" } } });
const keys = (passkeys: object[] = [], emailProven = true, canSendEmail = true): FakeReply => ({ data: { passkeys, emailProven, canSendEmail } });
const suspended = { id: "k1", name: "Celular", deviceType: "singleDevice", backedUp: false, createdAt: "2026-12-01T12:00:00.000Z", suspended: true };

function open(status: SecondFactorState["status"] | null, recovery: SecondFactorState["recovery"] = null) {
  useAuthStore.getState().setSession({ secondFactor: status && { required: true, status, dueAt: "2026-12-30T12:00:00.000Z", recovery } });
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuthContext.Provider value={{ isAuthenticated: true, loading: false, signOut } as unknown as AuthContextValue}>
        <MemoryRouter><ProtectedRoute><p>Painel</p></ProtectedRoute><StepUpDialog /></MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

// As telas entram por carga tardia: carregadas antes, o primeiro teste não espera por elas.
beforeAll(async () => { await import("./SecondFactorGate"); await import("./RecoveryInProgress"); }, 30_000);
beforeEach(() => signOut.mockReset());
afterEach(() => { act(() => useAuthStore.getState().clear()); vi.unstubAllGlobals(); });

describe("proteção da conta depois do prazo", () => {
  it.each(["recommended", "grace", "protected", "not_required", null] as const)("situação %s: o sistema abre normalmente", (status) => {
    fakeServer({});
    open(status);
    expect(screen.getByText("Painel")).toBeInTheDocument();
  });

  it("ativar com a chave de acesso: confirma a senha, mostra os códigos e volta ao sistema", async () => {
    fakeServer({
      "GET /api/auth/passkeys": keys(),
      "POST /api/auth/passkeys/registration/options": [stepUpRequired([]), { data: { challenge: "r" } }],
      "POST /api/auth/step-up/password": { data: tokens("com-senha") },
      "POST /api/auth/passkeys/registration/verify": { data: { id: "k1", recoveryCodes: codes } },
      "GET /api/auth/me": me("protected"),
    });
    const { container } = open("setup");
    const user = userEvent.setup();
    expect(await screen.findByRole("heading", { name: "Falta proteger a sua conta" })).toHaveFocus();
    expect(screen.queryByText("Painel")).toBeNull();
    expect(container).toHaveTextContent(/Você já teve o prazo; ative agora para continuar/u);
    expect(container).toHaveTextContent(/rosto, a digital ou o PIN/u);
    expect(container).not.toHaveTextContent(/2FA|MFA|TOTP|passkey|SMS/u);
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Criar chave de acesso" }));
    await user.type(await screen.findByLabelText("Senha atual"), "Senha#Atual2026");
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    expect(await screen.findByText("codigo-9")).toBeInTheDocument();
    expect(screen.queryByText("Painel")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Já guardei os códigos" }));
    expect(await screen.findByText("Painel")).toBeInTheDocument();
  });

  it("o aplicativo autenticador é a alternativa", async () => {
    fakeServer({
      "GET /api/auth/passkeys": keys(),
      "GET /api/auth/totp/status": { data: { enabled: false, pendingSetup: false, recoveryCodesRemaining: 0, reauthentication: "password" } },
    });
    open("setup");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Prefiro usar um aplicativo autenticador" }));
    expect(await screen.findByText("Verificação em duas etapas")).toBeInTheDocument();
  });

  it("sem o e-mail comprovado, mostra primeiro como comprovar", async () => {
    fakeServer({ "GET /api/auth/passkeys": keys([], false) });
    open("setup");
    expect(await screen.findByRole("button", { name: "Receber o link no e-mail" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Criar chave de acesso" })).toBeNull();
  });

  it("se o e-mail não sai, não oferece um link que não chegaria", async () => {
    fakeServer({ "GET /api/auth/passkeys": keys([], false, false) });
    const { container } = open("setup");
    await waitFor(() => expect(container).toHaveTextContent(/envio de e-mail não está funcionando/u));
    expect(screen.queryByRole("button", { name: "Receber o link no e-mail" })).toBeNull();
  });

  it.each(["grace", "confirm"] as const)("situação %s: a recuperação em andamento aparece e é parada com um toque", async (status) => {
    const server = fakeServer({
      "POST /api/auth/second-factor-requests/cancel": [{ status: 503, code: "X" }, { data: { cancelled: false, awaitingDecision: true } }],
      "GET /api/auth/me": me(status),
    });
    const { container } = open(status, { createdAt: "2027-01-01T12:00:00.000Z", waitUntil: "2027-01-04T12:00:00.000Z", contested: false, canCancel: false });
    const strip = await screen.findByRole("region", { name: "Recuperação da conta em andamento" });
    expect(strip).toHaveTextContent(/A partir de 04\/01\/2027/u);
    await expectNoAxeViolations(container);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Impedir que conclua sozinha" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Não foi possível fazer isso/u);
    await user.click(screen.getByRole("button", { name: "Impedir que conclua sozinha" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Recuperação da conta em andamento" })).toBeNull());
    expect(server.sent("POST /api/auth/second-factor-requests/cancel")).toHaveLength(2);
  });

  it("sem a conclusão automática, diz quem decide e o que fazer; quem usou o segundo fator cancela", async () => {
    fakeServer({});
    const waiting = { createdAt: "2027-01-01T12:00:00.000Z", waitUntil: null, contested: true };
    const first = open("grace", { ...waiting, canCancel: false });
    const strip = await screen.findByRole("region", { name: "Recuperação da conta em andamento" });
    expect(strip).toHaveTextContent(/não conclui mais sozinho: o dono da empresa ou a administração do DZ23 decide/u);
    expect(strip).toHaveTextContent(/crie uma senha nova em Esqueci minha senha/u);
    expect(screen.queryByRole("button", { name: /Cancelar|Impedir/u })).toBeNull();
    first.unmount();
    open("grace", { ...waiting, canCancel: true });
    expect(await screen.findByRole("button", { name: "Cancelar recuperação" })).toBeInTheDocument();
  });

  it("quem já tem proteção só confirma, com o que tem", async () => {
    fakeServer({
      "GET /api/auth/step-up": { data: { confirmed: false, methods: ["passkey", "recovery_code"] } },
      "POST /api/auth/step-up/code": { data: tokens("confirmado") },
      "GET /api/auth/me": me("protected"),
    });
    open("confirm");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Confirmar agora" }));
    await user.type(await screen.findByLabelText("Código de recuperação"), "codigo-1");
    await user.click(screen.getByRole("button", { name: "Confirmar código" }));
    expect(await screen.findByText("Painel")).toBeInTheDocument();
  });

  it("depois de redefinir a senha, reativa a chave com o aparelho dela", async () => {
    const server = fakeServer({
      "GET /api/auth/passkeys": keys([suspended]),
      "POST /api/auth/passkeys/k1/reactivation/options": { data: { challenge: "a" } },
      "POST /api/auth/passkeys/k1/reactivation/verify": { data: { ...suspended, suspended: false } },
      "POST /api/auth/passkeys/step-up/options": { data: { challenge: "b" } },
      "POST /api/auth/passkeys/step-up/verify": { data: tokens("com-chave") },
      "GET /api/auth/me": me("protected"),
    });
    open("review");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Reativar Celular" }));
    expect(await screen.findByText("Painel")).toBeInTheDocument();
    expect(server.sent("POST /api/auth/passkeys/step-up/verify")).toHaveLength(1);
  });

  it("o prazo acaba com a tela aberta: a recusa do servidor leva à tela de ativar, e dá para sair", async () => {
    fakeServer({
      "GET /api/auth/passkeys": keys(),
      "GET /api/parties": { status: 403, code: "SECOND_FACTOR_SETUP_REQUIRED", details: { status: "setup", dueAt: "2026-12-30T12:00:00.000Z" } },
    });
    open("grace");
    await act(async () => { await api.get("/api/parties", { skipGlobalErrorHandler: true }).catch(() => undefined); });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Sair" }));
    await waitFor(() => expect(signOut).toHaveBeenCalledOnce());
  });

  it("outra recusa 403 não abre a tela de ativar", async () => {
    fakeServer({ "GET /api/parties": { status: 403, code: "ACCESS_ACTION_DENIED" } });
    open("grace");
    await act(async () => { await api.get("/api/parties", { skipGlobalErrorHandler: true }).catch(() => undefined); });
    expect(screen.getByText("Painel")).toBeInTheDocument();
  });
});
