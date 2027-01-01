import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StepUpDialog } from "./StepUpDialog";
import { removeCertificate, uploadCertificate } from "@/features/fiscal/settings/api";
import { api } from "@/lib/api";
import { ApiKeysTab } from "@/pages/developers/components/ApiKeysTab";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { developerService } from "@/services/developer.service";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer, stepUpRequired, tokens, type FakeReply } from "@/test/fake-account-server";

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: vi.fn(async () => ({ id: "credencial" })),
  startRegistration: vi.fn(async () => ({ id: "credencial-nova" })),
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));

const CREATE = "POST /api/developer/api-keys";
const CREATED = { data: { apiKey: { id: "k1" }, oneTimeToken: "valor-mostrado-uma-vez" } };

function renderKeys() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ApiKeysTab />
      <StepUpDialog />
    </QueryClientProvider>,
  );
}

async function fillAndCreate(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /nova api key|nova chave/i }));
  const form = await screen.findByRole("dialog");
  await user.type(within(form).getAllByRole("textbox")[0]!, "Meu ERP");
  await user.click(within(form).getByRole("button", { name: /criar chave/i }));
}

const stepUpDialog = () => screen.findByRole("dialog", { name: "Confirme que é você" });

beforeEach(() => {
  vi.mocked(startAuthentication).mockClear();
  vi.mocked(startRegistration).mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("confirmação extra", () => {
  it("pede o código, troca o access token e repete a ação uma vez com o que foi digitado", async () => {
    const server = fakeServer({
      "GET /api/developer/api-keys": { data: [] },
      [CREATE]: [stepUpRequired(["totp", "recovery_code"]), CREATED],
      "POST /api/auth/step-up/code": [
        { status: 400, code: "TOTP_CODE_INVALID", message: "Código inválido." },
        { data: tokens("token-confirmado") },
      ],
    });
    const user = userEvent.setup();
    renderKeys();
    await fillAndCreate(user);

    const dialog = await stepUpDialog();
    expect(within(dialog).queryByRole("button", { name: "Confirmar com chave de acesso" })).not.toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(/por e-mail|passkey|webauthn/i);
    expect(dialog).toHaveTextContent(/Perdeu o aplicativo ou não reconhece o código pedido\? Saia, use Esqueci minha senha e, no link do e-mail, toque em Perdi meu aparelho\./);
    await expectNoAxeViolations(dialog);
    const field = within(dialog).getByLabelText(/código/i);
    await user.type(field, "111111");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar código" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Código incorreto");
    await user.type(field, "222222");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar código" }));

    expect(await screen.findByText("valor-mostrado-uma-vez")).toBeInTheDocument();
    const [first, second, ...rest] = server.sent(CREATE);
    expect(rest).toHaveLength(0);
    expect(second!.body).toEqual(first!.body);
    expect(second!.body).toMatchObject({ name: "Meu ERP" });
    expect(second!.authorization).toBe("Bearer token-confirmado");
  });

  it("confirma com a chave de acesso", async () => {
    const server = fakeServer({
      "GET /api/developer/api-keys": { data: [] },
      [CREATE]: [stepUpRequired(["passkey"]), CREATED],
      "POST /api/auth/passkeys/step-up/options": { data: { challenge: "c" } },
      "POST /api/auth/passkeys/step-up/verify": { data: tokens("token-da-chave") },
    });
    const user = userEvent.setup();
    renderKeys();
    await fillAndCreate(user);
    const dialog = await stepUpDialog();
    expect(dialog).toHaveTextContent(/não reconhece a chave de acesso pedida\? Saia e use Esqueci minha senha/);
    expect(dialog).not.toHaveTextContent(/toque em Perdi meu aparelho/); // aqui basta a redefinição da senha
    await user.click(within(dialog).getByRole("button", { name: "Confirmar com chave de acesso" }));

    expect(await screen.findByText("valor-mostrado-uma-vez")).toBeInTheDocument();
    expect(server.sent(CREATE)[1]!.authorization).toBe("Bearer token-da-chave");
  });

  it("cancelada, não repete a ação e mantém o formulário preenchido", async () => {
    const server = fakeServer({ "GET /api/developer/api-keys": { data: [] }, [CREATE]: stepUpRequired(["totp"]) });
    const user = userEvent.setup();
    renderKeys();
    await fillAndCreate(user);
    await user.click(within(await stepUpDialog()).getByRole("button", { name: "Cancelar" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirme que é você" })).not.toBeInTheDocument());
    expect(server.sent(CREATE)).toHaveLength(1);
    expect(screen.getByDisplayValue("Meu ERP")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /criar chave/i })).toHaveFocus());
  });

  it("sem método nenhum: senha, aplicativo, próximo código e só então a ação", async () => {
    const server = fakeServer({
      "GET /api/developer/api-keys": { data: [] },
      [CREATE]: [stepUpRequired([]), CREATED],
      "POST /api/auth/step-up/password": { data: tokens("token-da-senha") },
      "POST /api/auth/totp/setup": { data: { otpauthUrl: "otpauth://totp/DZ23:x?secret=ABCDEFGH" } },
      "POST /api/auth/totp/confirm": { data: { recoveryCodes: ["aaaa-1111", "bbbb-2222"] } },
      "POST /api/auth/step-up/code": { data: tokens("token-confirmado") },
    });
    const user = userEvent.setup();
    renderKeys();
    await fillAndCreate(user);
    const dialog = await stepUpDialog();
    await user.type(within(dialog).getByLabelText("Senha atual"), "senha-da-pessoa");
    await user.click(within(dialog).getByRole("button", { name: "Continuar" }));
    expect(await within(dialog).findByText(/PIN, digital ou rosto/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Usar aplicativo autenticador" }));
    await user.type(await within(dialog).findByLabelText("Código do aplicativo"), "123456");
    await user.click(within(dialog).getByRole("button", { name: "Ligar o aplicativo" }));
    expect(await within(dialog).findByText("aaaa-1111")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Já guardei os códigos" }));
    expect(dialog).toHaveTextContent(/o que você acabou de usar não vale de novo/);
    expect(server.sent(CREATE)).toHaveLength(1);
    await user.type(within(dialog).getByLabelText("Próximo código"), "654321");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar código" }));

    expect(await screen.findByText("valor-mostrado-uma-vez")).toBeInTheDocument();
    expect(server.sent("POST /api/auth/totp/setup")[0]).toMatchObject({ body: { currentPassword: "senha-da-pessoa" }, authorization: "Bearer token-da-senha" });
    expect(server.sent(CREATE)[1]!.authorization).toBe("Bearer token-confirmado");
  });

  it("sem método nenhum: cria a chave de acesso e ainda confirma com ela", async () => {
    const server = fakeServer({
      "GET /api/developer/api-keys": { data: [] },
      [CREATE]: [stepUpRequired([]), CREATED],
      "POST /api/auth/step-up/password": { data: tokens("token-da-senha") },
      "POST /api/auth/passkeys/registration/options": { data: { challenge: "r" } },
      "POST /api/auth/passkeys/registration/verify": { data: { id: "p1" } },
      "POST /api/auth/passkeys/step-up/options": { data: { challenge: "s" } },
      "POST /api/auth/passkeys/step-up/verify": { data: tokens("token-da-chave") },
    });
    const user = userEvent.setup();
    renderKeys();
    await fillAndCreate(user);
    const dialog = await stepUpDialog();
    await user.type(within(dialog).getByLabelText("Senha atual"), "senha-da-pessoa");
    await user.click(within(dialog).getByRole("button", { name: "Continuar" }));
    await user.click(await within(dialog).findByRole("button", { name: "Criar chave de acesso" }));
    expect(await within(dialog).findByRole("status")).toHaveTextContent("Chave de acesso criada");
    expect(server.sent(CREATE)).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar com chave de acesso" }));
    expect(await screen.findByText("valor-mostrado-uma-vez")).toBeInTheDocument();
  });

  it("chave que não confere a pessoa e nenhum outro método: orienta e avisa que o preenchido não fica guardado", async () => {
    fakeServer({
      "GET /api/developer/api-keys": { data: [] },
      [CREATE]: stepUpRequired(["passkey"]),
      "POST /api/auth/passkeys/step-up/options": { data: { challenge: "s" } },
      "POST /api/auth/passkeys/step-up/verify": { status: 403, code: "PASSKEY_VERIFICATION_REQUIRED" },
    });
    const user = userEvent.setup();
    renderKeys();
    await fillAndCreate(user);
    const dialog = await stepUpDialog();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar com chave de acesso" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/entre de novo com a chave de acesso e a senha.*não fica guardado/);
  });

  const CASES: Array<[string, string, () => Promise<unknown>]> = [
    ["editar chave de integração", "PATCH /api/developer/api-keys/k1", () => developerService.updateApiKey("k1", { name: "Outro" })],
    ["ligar ou desligar", "POST /api/developer/api-keys/k1/toggle", () => developerService.toggleApiKey("k1", false)],
    ["trocar", "POST /api/developer/api-keys/k1/rotate", () => developerService.rotateApiKey("k1")],
    ["revogar", "DELETE /api/developer/api-keys/k1", () => developerService.revokeApiKey("k1")],
    ["enviar certificado", "POST /api/fiscal/v2/certificates", () => uploadCertificate({ establishmentId: "e1", idempotencyKey: "i1", file: new File(["conteudo"], "a.pfx"), password: "senha-do-arquivo" })],
    ["remover certificado", "DELETE /api/fiscal/v2/certificates/e1", () => removeCertificate("e1")],
    ["remover chave de acesso", "DELETE /api/auth/passkeys/p1", () => api.delete("/api/auth/passkeys/p1", { skipGlobalErrorHandler: true })],
  ];

  it.each(CASES)("%s: confirma e repete com o mesmo conteúdo", async (_name, route, action) => {
    const server = fakeServer({
      [route]: [stepUpRequired(["totp"]), { data: { certificate: { id: "c1" }, oneTimeToken: "t", removed: true, removedAt: "2026-12-26T12:00:00.000Z" } }],
      "POST /api/auth/step-up/code": { data: tokens("token-confirmado") },
    });
    const user = userEvent.setup();
    render(<StepUpDialog />);
    const pending = action();
    const dialog = await stepUpDialog();
    await user.type(within(dialog).getByLabelText(/código/i), "123456");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar código" }));
    await pending;

    const [first, second] = server.sent(route);
    expect(second!.body).toEqual(first!.body);
    expect(second!.authorization).toBe("Bearer token-confirmado");
  });

  it("cadastro do primeiro método: a senha basta e o mesmo pedido é repetido", async () => {
    const options = "POST /api/auth/passkeys/registration/options";
    const server = fakeServer({
      [options]: [{ status: 403, code: "AUTH_REAUTH_REQUIRED", details: { reauthentication: "password" } }, { data: { challenge: "r" } }],
      "POST /api/auth/step-up/password": { data: tokens("token-da-senha") },
      "POST /api/auth/passkeys/registration/verify": { data: { id: "p1" } },
    });
    const user = userEvent.setup();
    render(<StepUpDialog />);
    const pending = PasskeyApiClient.register("Notebook");
    const dialog = await stepUpDialog();
    await user.type(within(dialog).getByLabelText("Senha atual"), "senha-da-pessoa");
    await user.click(within(dialog).getByRole("button", { name: "Continuar" }));
    await pending;
    expect(server.sent(options)[1]!.authorization).toBe("Bearer token-da-senha");
    expect(startRegistration).toHaveBeenCalledOnce();
  });

  const ROTATE = "POST /api/developer/api-keys/k1/rotate";
  const TOGGLE = "POST /api/developer/api-keys/k1/toggle";

  async function confirmByCode(user: ReturnType<typeof userEvent.setup>) {
    const dialog = await stepUpDialog();
    await user.type(within(dialog).getByLabelText(/código/i), "123456");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar código" }));
  }

  /** Resposta que só sai quando o teste mandar: o pedido fica no ar enquanto a janela é respondida. */
  function held(reply: FakeReply) {
    let release = () => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    return { handler: async () => { await wait; return reply; }, release: () => release() };
  }

  it.each([["juntas", false], ["a segunda recusada depois da confirmação", true]])(
    "duas ações sensíveis (%s): uma janela só e uma confirmação só",
    async (_name, late) => {
      const second = held(stepUpRequired(["totp"]));
      if (!late) second.release();
      const server = fakeServer({
        [ROTATE]: [stepUpRequired(["totp"]), { data: { oneTimeToken: "t" } }],
        [TOGGLE]: [second.handler, { data: {} }],
        "POST /api/auth/step-up/code": { data: tokens("token-confirmado") },
      });
      const user = userEvent.setup();
      render(<StepUpDialog />);
      const both = Promise.all([developerService.rotateApiKey("k1"), developerService.toggleApiKey("k1", false)]);
      await stepUpDialog();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      await confirmByCode(user);
      second.release();
      await both;
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(server.sent("POST /api/auth/step-up/code")).toHaveLength(1);
      expect(server.sent(TOGGLE)[1]!.authorization).toBe("Bearer token-confirmado");
    },
  );

  it.each([["juntas", false], ["a segunda recusada depois do cancelamento", true]])(
    "duas ações sensíveis (%s): cancelar encerra as duas",
    async (_name, late) => {
      const second = held(stepUpRequired(["totp"]));
      if (!late) second.release();
      const server = fakeServer({ [ROTATE]: stepUpRequired(["totp"]), [TOGGLE]: second.handler });
      const user = userEvent.setup();
      render(<StepUpDialog />);
      const both = Promise.allSettled([developerService.rotateApiKey("k1"), developerService.toggleApiKey("k1", false)]);
      await user.click(within(await stepUpDialog()).getByRole("button", { name: "Cancelar" }));
      second.release();
      const results = await both;
      expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(server.sent(ROTATE)).toHaveLength(1);
      expect(server.sent(TOGGLE)).toHaveLength(1);
    },
  );

  it("dois 403 seguidos depois de cancelar: a ação seguinte pergunta de novo", async () => {
    fakeServer({ [ROTATE]: stepUpRequired(["totp"]) });
    const user = userEvent.setup();
    render(<StepUpDialog />);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = developerService.rotateApiKey("k1").catch((error: Error) => error.message);
      await user.click(within(await stepUpDialog()).getByRole("button", { name: "Cancelar" }));
      expect(await result).toMatch(/cancelada/);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    }
  });

  it("403 sem a lista de métodos (rotas da plataforma) segue como antes, sem abrir a janela", async () => {
    fakeServer({ "GET /api/admin/x": { status: 403, code: "AUTH_STEP_UP_REQUIRED", message: "Confirme de novo." } });
    render(<StepUpDialog />);
    await expect(api.get("/api/admin/x", { retry: false, skipGlobalErrorHandler: true })).rejects.toMatchObject({ message: "Confirme de novo." });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
