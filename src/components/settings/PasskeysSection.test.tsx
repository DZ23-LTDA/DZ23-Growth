import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PasskeysSection } from "./PasskeysSection";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer, type FakeReply } from "@/test/fake-account-server";
import { useAuthStore } from "@/stores/authStore";

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(async () => ({ id: "credencial-nova" })),
}));

const LIST = "GET /api/auth/passkeys";
const used = { id: "p1", name: "Celular", deviceType: "multiDevice", backedUp: true, createdAt: "2026-07-27T12:00:00.000Z", lastUsedAt: "2026-12-01T12:00:00.000Z" };
const fresh = { id: "p2", name: "Notebook", deviceType: "singleDevice", backedUp: false, createdAt: "2026-07-28T12:00:00.000Z" };
const two: FakeReply = { data: { passkeys: [used, fresh], emailProven: true } };
const ADD = { name: "Adicionar nova chave de acesso" };

beforeEach(() => vi.mocked(startRegistration).mockClear());
afterEach(() => vi.unstubAllGlobals());

async function removeNotebook(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Remover Notebook" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent(/outras sessões.*serão encerradas/);
  await user.click(within(dialog).getByRole("button", { name: "Remover" }));
}

describe("Chaves de acesso", () => {
  it("lista nome, tipo, criação e último uso, com o aviso de computador compartilhado", async () => {
    fakeServer({ [LIST]: two });
    const { container } = render(<PasskeysSection />);
    const [first, second] = await screen.findAllByRole("listitem");
    expect(first).toHaveTextContent(/Celular.*Criada em 27\/07\/2026.*Último uso em 01\/12\/2026.*Sincronizada/);
    expect(second).toHaveTextContent(/Notebook.*Ainda não usada.*Só em um aparelho/);
    expect(container).toHaveTextContent(/computador compartilhado.*PIN daquele Windows.*QR code/);
    expect(screen.getByRole("heading", { name: "Chaves de acesso" })).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/passkey/i);
    await expectNoAxeViolations(container);
  });

  it("adiciona uma nova chave e devolve o foco ao botão", async () => {
    const server = fakeServer({
      [LIST]: { data: { passkeys: [] } },
      "POST /api/auth/passkeys/registration/options": { data: { challenge: "r" } },
      "POST /api/auth/passkeys/registration/verify": { data: fresh },
    });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await screen.findByText("Nenhuma chave de acesso");
    await user.type(screen.getByLabelText("Nome da chave de acesso"), "Notebook");
    await user.click(screen.getByRole("button", ADD));
    expect(await screen.findByText("Ainda não usada", { exact: false })).toBeInTheDocument();
    expect(server.sent("POST /api/auth/passkeys/registration/verify")[0]!.body).toMatchObject({ name: "Notebook" });
    await waitFor(() => expect(screen.getByRole("button", ADD)).toHaveFocus());
  });

  it("a primeira chave traz os códigos de recuperação, mostrados uma vez, e avisa quem mostra quantos restam", async () => {
    fakeServer({
      [LIST]: { data: { passkeys: [] } },
      "POST /api/auth/passkeys/registration/options": { data: { challenge: "r" } },
      "POST /api/auth/passkeys/registration/verify": { data: { ...fresh, recoveryCodes: ["AAAA-1111", "BBBB-2222"] } },
    });
    const user = userEvent.setup();
    const created = vi.fn();
    const { container } = render(<PasskeysSection onCodesCreated={created} />);
    await user.click(await screen.findByRole("button", ADD));
    const list = await screen.findByRole("list", { name: "Códigos de recuperação" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(created).toHaveBeenCalledTimes(1);
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Já guardei os códigos" }));
    expect(container).not.toHaveTextContent("AAAA-1111");
    await waitFor(() => expect(screen.getByRole("button", ADD)).toHaveFocus());
  });

  it("criar a chave atualiza a situação da conta na sessão: o Início para de pedir a proteção", async () => {
    useAuthStore.getState().setSession({ secondFactor: { required: true, status: "grace", dueAt: "2027-01-08T15:00:00.000Z" } });
    fakeServer({
      [LIST]: { data: { passkeys: [] } },
      "POST /api/auth/passkeys/registration/options": { data: { challenge: "r" } },
      "POST /api/auth/passkeys/registration/verify": { data: fresh },
      "GET /api/auth/me": { data: { secondFactor: { required: true, status: "protected", dueAt: null } } },
    });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await user.click(await screen.findByRole("button", ADD));
    await waitFor(() => expect(useAuthStore.getState().secondFactor?.status).toBe("protected"));
  });

  it("sem o e-mail confirmado, explica e oferece o link no lugar de um erro seco", async () => {
    fakeServer({ [LIST]: { data: { passkeys: [] } }, "POST /api/auth/passkeys/registration/options": { status: 403, code: "AUTH_EMAIL_PROOF_REQUIRED" } });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await user.click(await screen.findByRole("button", ADD));
    expect(await screen.findByRole("button", { name: "Receber o link no e-mail" })).toBeInTheDocument();
    expect(document.body).toHaveTextContent(/falta confirmar que este e-mail é seu.*senha de novo/);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", ADD)).toBeDisabled();
  });

  it("com o e-mail por confirmar, explica antes de qualquer tentativa", async () => {
    const server = fakeServer({ [LIST]: { data: { passkeys: [], emailProven: false } } });
    render(<PasskeysSection />);
    expect(await screen.findByRole("button", { name: "Receber o link no e-mail" })).toBeInTheDocument();
    expect(screen.getByRole("button", ADD)).toBeDisabled();
    expect(server.sent("POST /api/auth/passkeys/registration/options")).toHaveLength(0);
  });

  it("chave suspensa: explica, reativa com o próprio aparelho e continua removível", async () => {
    vi.mocked(startAuthentication).mockResolvedValueOnce({ id: "credencial" } as never);
    const suspended = { ...fresh, suspended: true };
    const server = fakeServer({
      [LIST]: { data: { passkeys: [used, suspended], emailProven: true } },
      "POST /api/auth/passkeys/p2/reactivation/options": { data: { challenge: "s" } },
      "POST /api/auth/passkeys/p2/reactivation/verify": { data: { ...fresh, suspended: false } },
    });
    const user = userEvent.setup();
    const { container } = render(<PasskeysSection />);
    expect(await screen.findByText(/ficaram suspensas.*Reative só as que você reconhece/)).toBeInTheDocument();
    expect(screen.getByText("Suspensa")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reativar Celular" })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Remover Notebook" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/está suspensa/);
    expect(dialog).not.toHaveTextContent(/não vai mais entrar/);
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));

    await user.click(screen.getByRole("button", { name: "Reativar Notebook" }));
    await waitFor(() => expect(screen.queryByText("Suspensa")).not.toBeInTheDocument());
    expect(screen.queryByText(/ficaram suspensas/)).not.toBeInTheDocument();
    expect(server.sent("POST /api/auth/passkeys/p2/reactivation/verify")[0]!.body).toEqual({ response: { id: "credencial" } });
  });

  it("aparelho errado na reativação: diz o que houve e a chave continua suspensa", async () => {
    vi.mocked(startAuthentication).mockResolvedValueOnce({ id: "outra" } as never);
    fakeServer({
      [LIST]: { data: { passkeys: [{ ...fresh, suspended: true }], emailProven: true } },
      "POST /api/auth/passkeys/p2/reactivation/options": { data: { challenge: "s" } },
      "POST /api/auth/passkeys/p2/reactivation/verify": { status: 401, code: "PASSKEY_AUTHENTICATION_INVALID" },
    });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await user.click(await screen.findByRole("button", { name: "Reativar Notebook" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/mesmo aparelho/);
    expect(screen.getByText("Suspensa")).toBeInTheDocument();
  });

  it("no celular, os textos falam do celular", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) Mobile Safari/537.36" });
    fakeServer({ [LIST]: two });
    const { container } = render(<PasskeysSection />);
    await screen.findByText("Celular");
    expect(container).toHaveTextContent(/salvar neste celular.*Se este celular é compartilhado/);
    expect(container).not.toHaveTextContent(/neste computador/);
  });

  it("cancelar a remoção devolve o foco; confirmar remove", async () => {
    fakeServer({ [LIST]: two, "DELETE /api/auth/passkeys/p2": { data: { removed: true, revokedOtherSessions: 2 } } });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await user.click(await screen.findByRole("button", { name: "Remover Notebook" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /cancelar/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remover Notebook" })).toHaveFocus());
    await removeNotebook(user);
    await waitFor(() => expect(screen.queryByText("Notebook")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", ADD)).toHaveFocus());
  });

  it("recusa remover o último jeito de entrar e diz o que fazer", async () => {
    fakeServer({ [LIST]: two, "DELETE /api/auth/passkeys/p2": { status: 409, code: "AUTH_LAST_SIGN_IN_METHOD" } });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await removeNotebook(user);
    await waitFor(() => expect(document.body).toHaveTextContent(/única forma de entrar.*não foi removida/));
    expect(screen.getByText("Notebook")).toBeInTheDocument();
  });

  it("falha ao carregar tem como tentar de novo", async () => {
    fakeServer({ [LIST]: [{ status: 500, code: "X" }, two] });
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await user.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Celular")).toBeInTheDocument();
  });
});
