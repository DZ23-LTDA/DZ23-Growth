import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer } from "@/test/fake-account-server";
import { useAuthStore } from "@/stores/authStore";
import { SecurityTotpCard } from "./SecurityTotpCard";

/*
 * F1-E3: cartão "Verificação em duas etapas" em Configurações > Segurança. Liga com o código do
 * aplicativo, mostra os 10 códigos de recuperação UMA vez e desliga com um código.
 */

const { statusMock, setupMock, confirmMock, disableMock, toastSuccess, toastError } = vi.hoisted(() => ({
  statusMock: vi.fn(),
  setupMock: vi.fn(),
  confirmMock: vi.fn(),
  disableMock: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/services/auth/totp-api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/auth/totp-api-client")>()),
  TotpApiClient: { status: statusMock, setup: setupMock, confirm: confirmMock, disable: disableMock },
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));

const otpauthUrl = "otpauth://totp/DZ23:dono%40empresa.com.br?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=DZ23&algorithm=SHA1&digits=6&period=30";
const recoveryCodes = Array.from({ length: 10 }, (_, index) => `abcd${index}-efgh${index}`);

describe("SecurityTotpCard", () => {
  beforeEach(() => {
    for (const mock of [statusMock, setupMock, confirmMock, disableMock, toastSuccess, toastError]) mock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("mostra carregando e depois o estado desligado com o botão de ligar", async () => {
    statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
    render(<SecurityTotpCard />);
    expect(screen.getByRole("status")).toHaveTextContent(/carregando/i);
    expect(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" })).toBeInTheDocument();
    expect(screen.getByText(/desligada/i)).toBeInTheDocument();
  });

  it("liga: mostra o segredo para digitar, confere o código e mostra os 10 códigos uma vez", async () => {
    statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
    setupMock.mockResolvedValue({ otpauthUrl });
    confirmMock.mockResolvedValue({ recoveryCodes });
    const actor = userEvent.setup();
    const { container } = render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
    await actor.type(await screen.findByLabelText("Senha atual"), "minha-senha-atual");
    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    await waitFor(() => expect(setupMock).toHaveBeenCalledWith("minha-senha-atual"));
    expect(await screen.findByText("GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ")).toBeInTheDocument();
    await expectNoAxeViolations(container);
    expect(screen.getByRole("link", { name: /abrir no aplicativo autenticador/i })).toHaveAttribute("href", otpauthUrl);

    await actor.type(screen.getByLabelText("Código do aplicativo"), "287082");
    await actor.click(screen.getByRole("button", { name: "Confirmar e ligar" }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith("287082"));
    const list = await screen.findByRole("list", { name: "Códigos de recuperação" });
    expect(list.querySelectorAll("li")).toHaveLength(10);
    expect(screen.getByText(/guarde estes códigos/i)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await actor.click(screen.getByRole("button", { name: "Já guardei os códigos" }));
    expect(screen.queryByRole("list", { name: "Códigos de recuperação" })).not.toBeInTheDocument();
    expect(screen.queryByText(recoveryCodes[0]!)).not.toBeInTheDocument();
    expect(screen.getByText(/ligada/i)).toBeInTheDocument();
  });

  it("ligar atualiza a situação da conta na sessão; na tela de ativação, só depois de guardar os códigos", async () => {
    const server = fakeServer({ "GET /api/auth/me": { data: { secondFactor: { required: true, status: "protected", dueAt: null } } } });
    const actor = userEvent.setup();
    const turnOn = async (gate: boolean, onEnabled: () => void) => {
      useAuthStore.getState().setSession({ secondFactor: { required: true, status: "grace", dueAt: "2027-01-08T15:00:00.000Z" } });
      statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
      setupMock.mockResolvedValue({ otpauthUrl });
      confirmMock.mockResolvedValue({ recoveryCodes });
      const { unmount } = render(<SecurityTotpCard gate={gate} onEnabled={onEnabled} />);
      await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
      await actor.type(await screen.findByLabelText("Senha atual"), "minha-senha-atual");
      await actor.click(screen.getByRole("button", { name: "Continuar" }));
      await actor.type(await screen.findByLabelText("Código do aplicativo"), "287082");
      await actor.click(screen.getByRole("button", { name: "Confirmar e ligar" }));
      await screen.findByRole("list", { name: "Códigos de recuperação" });
      return unmount;
    };
    const activated = vi.fn();
    const leave = await turnOn(true, activated);
    expect(server.sent("GET /api/auth/me")).toHaveLength(0);
    await actor.click(screen.getByRole("button", { name: "Já guardei os códigos" }));
    expect(activated).toHaveBeenCalledOnce();
    leave();

    await turnOn(false, activated);
    await waitFor(() => expect(useAuthStore.getState().secondFactor?.status).toBe("protected"));
  });

  it("código errado na confirmação mostra a mensagem e mantém o formulário", async () => {
    statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
    setupMock.mockResolvedValue({ otpauthUrl });
    confirmMock.mockRejectedValue(new ApiError({ code: "server", message: "x", httpStatus: 400, details: { serverCode: "TOTP_CODE_INVALID" } }));
    const actor = userEvent.setup();
    render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
    await actor.type(await screen.findByLabelText("Senha atual"), "minha-senha-atual");
    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    await actor.type(await screen.findByLabelText("Código do aplicativo"), "000000");
    await actor.click(screen.getByRole("button", { name: "Confirmar e ligar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Código incorreto");
    expect(screen.getByLabelText("Código do aplicativo")).toBeInTheDocument();
  });

  it("ligada: mostra quantos códigos restam e desliga com um código", async () => {
    statusMock.mockResolvedValue({ enabled: true, pendingSetup: false, recoveryCodesRemaining: 7 });
    disableMock.mockResolvedValue(undefined);
    const actor = userEvent.setup();
    render(<SecurityTotpCard />);

    expect(await screen.findByText(/7 códigos de recuperação/i)).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "Desligar" }));
    await actor.type(screen.getByLabelText("Código para desligar"), "123456");
    await actor.click(screen.getByRole("button", { name: "Confirmar e desligar" }));
    await waitFor(() => expect(disableMock).toHaveBeenCalledWith("123456"));
    expect(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" })).toBeInTheDocument();
  });

  it("FIX1: ligar pede a senha atual; sem ela não chama o servidor; senha errada mostra o aviso", async () => {
    statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
    setupMock.mockRejectedValue(new ApiError({ code: "server", message: "x", httpStatus: 400, details: { serverCode: "AUTH_PASSWORD_CURRENT_INVALID" } }));
    const actor = userEvent.setup();
    const { container } = render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
    await actor.click(await screen.findByRole("button", { name: "Continuar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/digite sua senha atual/i);
    expect(setupMock).not.toHaveBeenCalled();
    await expectNoAxeViolations(container);

    await actor.type(screen.getByLabelText("Senha atual"), "senha-errada");
    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/senha atual não confere/i);
    expect(screen.queryByText(/GEZD/)).not.toBeInTheDocument();
  });

  // F1-FIX3 item 3: só a senha não desliga mais; o formulário pede só o código (aplicativo ou recuperação).
  it("FIX3: desligar pede só o código (sem campo de senha); vazio não chama o servidor", async () => {
    statusMock.mockResolvedValue({ enabled: true, pendingSetup: false, recoveryCodesRemaining: 7, reauthentication: "password" });
    disableMock.mockResolvedValue(undefined);
    const actor = userEvent.setup();
    const { container } = render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Desligar" }));
    expect(screen.queryByLabelText(/senha/i)).not.toBeInTheDocument();
    expect(screen.getByText(/código de recuperação/i)).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "Confirmar e desligar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/digite um código do aplicativo ou de recuperação/i);
    expect(disableMock).not.toHaveBeenCalled();
    await expectNoAxeViolations(container);
    await actor.type(screen.getByLabelText("Código para desligar"), "abcde-fghij");
    await actor.click(screen.getByRole("button", { name: "Confirmar e desligar" }));
    await waitFor(() => expect(disableMock).toHaveBeenCalledWith("abcde-fghij"));
  });

  it("FIX3: código errado ao desligar: o erro fica no campo do código e o que foi digitado não some", async () => {
    statusMock.mockResolvedValue({ enabled: true, pendingSetup: false, recoveryCodesRemaining: 7, reauthentication: "password" });
    disableMock.mockRejectedValue(new ApiError({ code: "server", message: "x", httpStatus: 400, details: { serverCode: "TOTP_CODE_INVALID" } }));
    const actor = userEvent.setup();
    render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Desligar" }));
    const field = screen.getByLabelText("Código para desligar");
    await actor.type(field, "000000");
    await actor.click(screen.getByRole("button", { name: "Confirmar e desligar" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Código incorreto");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field.getAttribute("aria-describedby")).toBe(alert.id);
    expect(field).toHaveValue("000000");
  });

  it("FIX3: senha errada ao ligar: o erro fica no campo da senha e a senha digitada não some", async () => {
    statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0, reauthentication: "password" });
    setupMock.mockRejectedValue(new ApiError({ code: "server", message: "x", httpStatus: 400, details: { serverCode: "AUTH_PASSWORD_CURRENT_INVALID" } }));
    const actor = userEvent.setup();
    render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
    const field = await screen.findByLabelText("Senha atual");
    await actor.type(field, "senha-errada");
    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/senha atual não confere/i);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field.getAttribute("aria-describedby")).toBe(alert.id);
    expect(field).toHaveValue("senha-errada");
  });

  // F1-FIX3 item 4: conta só com Google liga o 2FA com o login recente, sem campo de senha.
  it("FIX3: conta só com Google liga sem senha (login recente); passou do prazo, pede para entrar de novo", async () => {
    statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0, reauthentication: "recent_login" });
    setupMock
      .mockRejectedValueOnce(new ApiError({ code: "server", message: "x", httpStatus: 403, details: { serverCode: "AUTH_REAUTH_REQUIRED" } }))
      .mockResolvedValueOnce({ otpauthUrl });
    const actor = userEvent.setup();
    const { container } = render(<SecurityTotpCard />);

    await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
    expect(screen.queryByLabelText("Senha atual")).not.toBeInTheDocument();
    expect(screen.getByText(/entrou com o google/i)).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    await waitFor(() => expect(setupMock).toHaveBeenCalledWith(undefined));
    expect(await screen.findByRole("alert")).toHaveTextContent(/saia e entre de novo com o google/i);
    await expectNoAxeViolations(container);

    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    expect(await screen.findByText("GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ")).toBeInTheDocument();
  });

  it("falha ao carregar mostra erro com ação de tentar de novo", async () => {
    statusMock.mockRejectedValueOnce(new Error("rede")).mockResolvedValueOnce({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
    const actor = userEvent.setup();
    render(<SecurityTotpCard />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/não foi possível carregar/i);
    await actor.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" })).toBeInTheDocument();
  });
});
