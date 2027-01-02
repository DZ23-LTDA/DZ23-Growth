import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startRegistration } from "@simplewebauthn/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PasskeyInvite } from "./PasskeyInvite";
import { StepUpDialog } from "./StepUpDialog";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer, stepUpRequired, tokens } from "@/test/fake-account-server";
import { useAuthStore } from "@/stores/authStore";

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: vi.fn(async () => ({ id: "credencial" })),
  startRegistration: vi.fn(),
}));

const OPTIONS = "POST /api/auth/passkeys/registration/options";
const VERIFY = "POST /api/auth/passkeys/registration/verify";
const CREATE = { name: "Criar chave de acesso" };
const onPhone = { id: "nova", authenticatorAttachment: "cross-platform", response: { transports: ["hybrid"] } };

beforeEach(() => vi.mocked(startRegistration).mockReset().mockResolvedValue(onPhone as never));
afterEach(() => vi.unstubAllGlobals());

describe("convite da chave de acesso", () => {
  it("explica onde salvar, e Agora não apenas segue", async () => {
    const done = vi.fn();
    const { container } = render(<PasskeyInvite onDone={done} />);
    expect(container).toHaveTextContent(/Windows Hello ou Touch ID.*QR code.*cadastrar os dois/);
    expect(screen.getByRole("heading", CREATE)).toHaveFocus();
    await expectNoAxeViolations(container);
    await userEvent.setup().click(screen.getByRole("button", { name: "Agora não" }));
    expect(done).toHaveBeenCalledOnce();
  });

  it("no celular, os textos falam do celular", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148" });
    const { container } = render(<PasskeyInvite onDone={vi.fn()} />);
    expect(container).toHaveTextContent(/salvar neste celular ou em outro aparelho.*Se este celular é compartilhado/);
    expect(container).not.toHaveTextContent(/este computador/);
  });

  it("criar a chave atualiza a situação da conta na sessão", async () => {
    useAuthStore.getState().setSession({ secondFactor: { required: true, status: "grace", dueAt: "2027-01-08T15:00:00.000Z" } });
    fakeServer({ [OPTIONS]: { data: { challenge: "r" } }, [VERIFY]: { data: { id: "p" } }, "GET /api/auth/me": { data: { secondFactor: { required: true, status: "protected", dueAt: null } } } });
    render(<PasskeyInvite onDone={vi.fn()} />);
    await userEvent.setup().click(screen.getByRole("button", CREATE));
    await waitFor(() => expect(useAuthStore.getState().secondFactor?.status).toBe("protected"));
  });

  it("depois da primeira, oferece a reserva; o nome diz onde ficou e não se repete", async () => {
    const server = fakeServer({
      [OPTIONS]: [{ data: { challenge: "r" } }, stepUpRequired(["passkey"]), { data: { challenge: "r2" } }],
      [VERIFY]: { data: { id: "p" } },
      "POST /api/auth/passkeys/step-up/options": { data: { challenge: "s" } },
      "POST /api/auth/passkeys/step-up/verify": { data: tokens("token-da-chave") },
    });
    const done = vi.fn();
    const user = userEvent.setup();
    render(<><PasskeyInvite onDone={done} /><StepUpDialog /></>);
    await user.click(screen.getByRole("button", CREATE));
    expect(await screen.findByRole("heading", { name: "Quer cadastrar outro aparelho como reserva?" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Concluir" })).toBeEnabled();
    expect(done).not.toHaveBeenCalled();

    // Outro método já existe: o servidor pede a confirmação antes de cadastrar o segundo.
    await user.click(screen.getByRole("button", { name: "Cadastrar outro aparelho" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Confirmar com chave de acesso" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Criada: Celular e Celular 2.");
    expect(server.sent(VERIFY).map((request) => (request.body as { name: string }).name)).toEqual(["Celular", "Celular 2"]);
    await user.click(screen.getByRole("button", { name: "Concluir" }));
    expect(done).toHaveBeenCalledOnce();
  });

  it("senha pedida na hora: cancelar não prende a pessoa; confirmar conclui o cadastro", async () => {
    fakeServer({
      [OPTIONS]: [
        { status: 403, code: "AUTH_REAUTH_REQUIRED", details: { reauthentication: "password" } },
        { status: 403, code: "AUTH_REAUTH_REQUIRED", details: { reauthentication: "password" } },
        { data: { challenge: "r" } },
      ],
      "POST /api/auth/step-up/password": { data: tokens("token-da-senha") },
      [VERIFY]: { data: { id: "p" } },
    });
    const done = vi.fn();
    const user = userEvent.setup();
    render(<><PasskeyInvite onDone={done} /><StepUpDialog /></>);
    await user.click(screen.getByRole("button", CREATE));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancelar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/cancelada/);
    expect(screen.getByRole("button", { name: "Agora não" })).toBeEnabled();

    await user.click(screen.getByRole("button", CREATE));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Confirme que é você");
    await user.type(within(dialog).getByLabelText("Senha atual"), "senha-da-pessoa");
    await user.click(within(dialog).getByRole("button", { name: "Continuar" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Criada: Celular.");
  });

  it("e-mail não comprovado: explica, oferece o link e deixa seguir", async () => {
    fakeServer({ [OPTIONS]: { status: 403, code: "AUTH_EMAIL_PROOF_REQUIRED" } });
    const done = vi.fn();
    const user = userEvent.setup();
    render(<PasskeyInvite onDone={done} email="pessoa@exemplo.com.br" />);
    await user.click(screen.getByRole("button", CREATE));
    expect(await screen.findByRole("button", { name: "Receber o link no e-mail" })).toBeInTheDocument();
    expect(screen.queryByRole("button", CREATE)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Agora não" }));
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
  });
});
