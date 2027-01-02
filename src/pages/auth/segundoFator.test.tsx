import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startAuthentication } from "@simplewebauthn/browser";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

/** Redefinição de senha de conta com segundo fator: pede o código, mostra as chaves suspensas e oferece a saída. */
const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<object>()), api: { post, get: vi.fn() } }));
vi.mock("@simplewebauthn/browser", () => ({ browserSupportsWebAuthn: () => true, startAuthentication: vi.fn(async () => ({ id: "credencial" })), startRegistration: vi.fn() }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { ResetPasswordPage } from "./ResetPasswordPage";

const refused = (serverCode: string, httpStatus: number) => new ApiError({ code: "validation", message: "x", httpStatus, details: { serverCode } });

async function submitPassword() {
  render(
    <MemoryRouter initialEntries={["/auth/reset?token=link-do-email"]}>
      <Routes>
        <Route path="/auth/reset" element={<ResetPasswordPage />} />
        <Route path="/auth/login" element={<p>Tela de entrada</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const actor = userEvent.setup();
  await actor.type(screen.getByLabelText("Nova senha"), "Senha#Nova2026");
  await actor.type(screen.getByLabelText("Confirmar senha"), "Senha#Nova2026");
  await actor.click(screen.getByRole("button", { name: "Redefinir" }));
  return actor;
}

describe("redefinição de senha com segundo fator", () => {
  beforeEach(() => post.mockReset());

  it("pede o código quando o servidor exige, envia-o e mostra as chaves de API suspensas", async () => {
    post.mockRejectedValueOnce(refused("AUTH_RESET_SECOND_FACTOR_REQUIRED", 403))
      .mockResolvedValueOnce({ data: { ok: true, suspendedApiKeys: [{ name: "Loja virtual", maskedToken: "dz23_live_ab…yz" }] } });
    const actor = await submitPassword();

    const field = await screen.findByLabelText("Código do aplicativo autenticador ou de recuperação");
    expect(field).toHaveAttribute("autocomplete", "one-time-code");
    // Código de recuperação tem letras.
    expect(field).toHaveAttribute("inputmode", "text");
    await actor.type(field, "123456");
    await actor.click(screen.getByRole("button", { name: "Redefinir" }));

    expect(await screen.findByText(/Loja virtual/u)).toBeInTheDocument();
    expect(post.mock.calls[0]?.[1]).toEqual({ token: "link-do-email", password: "Senha#Nova2026" });
    expect(post.mock.calls[1]?.[1]).toEqual({ token: "link-do-email", password: "Senha#Nova2026", code: "123456" });
    expect(screen.getByRole("link", { name: "Entrar" })).toHaveAttribute("href", "/auth/login");
    await expectNoAxeViolations(document.body);
  });

  it("quem não reconhece a verificação registra o pedido e continua sem entrar", async () => {
    post.mockRejectedValueOnce(refused("AUTH_RESET_SECOND_FACTOR_REQUIRED", 403)).mockResolvedValueOnce({ data: { accepted: true } });
    const actor = await submitPassword();

    await actor.click(await screen.findByRole("button", { name: "Não fui eu que liguei esta verificação" }));

    expect(await screen.findByText(/Pedido registrado.*se passarem 7 dias sem resposta, peça de novo/u)).toBeInTheDocument();
    expect(post).toHaveBeenLastCalledWith("/api/auth/second-factor-requests", { resetToken: "link-do-email" }, expect.anything());
    expect(screen.queryByText("Tela de entrada")).not.toBeInTheDocument();
  });

  it("depois de uma recusa, diz quanto esperar para pedir de novo", async () => {
    post.mockRejectedValueOnce(refused("AUTH_RESET_SECOND_FACTOR_REQUIRED", 403)).mockRejectedValueOnce(refused("AUTH_SECOND_FACTOR_REQUEST_RECENT", 429));
    const actor = await submitPassword();
    await actor.click(await screen.findByRole("button", { name: "Não fui eu que liguei esta verificação" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/24 horas/u);
  });

  it("sem segundo fator nem chaves, segue direto para a entrada", async () => {
    post.mockResolvedValueOnce({ data: { ok: true, suspendedApiKeys: [] } });
    await submitPassword();
    expect(await screen.findByText("Tela de entrada")).toBeInTheDocument();
  });

  describe("revisão das chaves de acesso", () => {
    const phone = { id: "p1", name: "Celular", deviceType: "multiDevice", backedUp: true, createdAt: "2026-07-27T12:00:00.000Z", lastUsedAt: "2026-12-01T12:00:00.000Z", suspended: true };
    const unknown = { id: "p2", name: "Notebook", deviceType: "singleDevice", backedUp: false, createdAt: "2026-12-26T12:00:00.000Z", suspended: true };
    const reset = (extra: object = {}) => ({ data: { ok: true, suspendedApiKeys: [], passkeyReview: { ticket: "bilhete", expiresAt: "2026-12-27T12:15:00.000Z", passkeys: [phone, unknown] }, ...extra } });

    it("mostra aparelho, data e último uso; reativa a reconhecida com o aparelho e remove as outras ao concluir", async () => {
      post.mockResolvedValueOnce(reset()).mockResolvedValueOnce({ data: { challenge: "s" } })
        .mockResolvedValueOnce({ data: { ...phone, suspended: false } }).mockResolvedValueOnce({ data: { removed: 1 } });
      const actor = await submitPassword();

      expect(await screen.findByRole("heading", { name: "Revise suas chaves de acesso" })).toBeInTheDocument();
      expect(screen.getByText(/foram suspensas/u)).toHaveFocus();
      const [first, second] = screen.getAllByRole("listitem");
      expect(first).toHaveTextContent(/Celular.*Sincronizada.*Criada em 27\/07\/2026.*Último uso em 01\/12\/2026/u);
      expect(second).toHaveTextContent(/Notebook.*Só em um aparelho.*Criada em 26\/12\/2026.*Ainda não usada/u);
      await expectNoAxeViolations(document.body);

      await actor.click(screen.getByRole("button", { name: "Reativar Celular" }));
      expect(await screen.findByText("Reativada")).toBeInTheDocument();
      expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: "s" } });
      expect(post).toHaveBeenLastCalledWith("/api/auth/passkeys/review/verify", { ticket: "bilhete", passkeyId: "p1", response: { id: "credencial" } }, expect.anything());
      await actor.click(screen.getByRole("button", { name: "Concluir sem a chave que sobrou" }));
      expect(await screen.findByText("Tela de entrada")).toBeInTheDocument();
      expect(post).toHaveBeenLastCalledWith("/api/auth/passkeys/review/finish", { ticket: "bilhete" }, expect.anything());
    });

    it("cancelar no navegador não muda nada; decidir depois segue sem remover", async () => {
      post.mockResolvedValueOnce(reset()).mockResolvedValueOnce({ data: { challenge: "s" } });
      vi.mocked(startAuthentication).mockRejectedValueOnce(Object.assign(new Error("x"), { name: "NotAllowedError" }));
      const actor = await submitPassword();
      await actor.click(await screen.findByRole("button", { name: "Reativar Notebook" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/Nada mudou/u);
      expect(screen.getByRole("button", { name: "Concluir sem as 2 que sobraram" })).toBeEnabled();
      await actor.click(screen.getByRole("button", { name: "Decidir depois" }));
      expect(await screen.findByText("Tela de entrada")).toBeInTheDocument();
      expect(post).toHaveBeenCalledTimes(2);
    });

    it("prazo acabado: diz onde continuar e só deixa entrar", async () => {
      post.mockResolvedValueOnce(reset()).mockRejectedValueOnce(refused("PASSKEY_REVIEW_EXPIRED", 410));
      const actor = await submitPassword();
      await actor.click(await screen.findByRole("button", { name: "Concluir sem as 2 que sobraram" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/Configurações, Segurança/u);
      expect(screen.queryByRole("button", { name: /Concluir/u })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reativar Celular" })).toBeDisabled();
      await actor.click(screen.getByRole("button", { name: "Entrar" }));
      expect(await screen.findByText("Tela de entrada")).toBeInTheDocument();
    });

    it("com chaves de API também suspensas, elas aparecem depois da revisão", async () => {
      post.mockResolvedValueOnce(reset({ suspendedApiKeys: [{ name: "Loja virtual", maskedToken: "dz23_live_ab…yz" }] }));
      const actor = await submitPassword();
      await actor.click(await screen.findByRole("button", { name: "Decidir depois" }));
      expect(await screen.findByText(/Loja virtual/u)).toBeInTheDocument();
    });
  });

  describe("Perdi meu aparelho", () => {
    async function ask(password?: string) {
      render(<MemoryRouter initialEntries={["/auth/reset?token=link-do-email"]}><ResetPasswordPage /></MemoryRouter>);
      const actor = userEvent.setup();
      await actor.click(screen.getByRole("button", { name: "Perdi meu aparelho" }));
      if (password) await actor.type(screen.getByLabelText("Senha atual (se você lembra)"), password);
      await actor.click(screen.getByRole("button", { name: "Recuperar o acesso" }));
    }

    it("com a senha atual, diz a partir de quando a própria pessoa conclui; nada é liberado na hora", async () => {
      post.mockResolvedValueOnce({ data: { accepted: true, waitUntil: "2027-01-04T15:00:00.000Z" } });
      await ask("Senha#Atual2026");
      const answer = await screen.findByRole("status");
      expect(answer).toHaveTextContent(/A partir de 04\/01\/2027/u);
      expect(answer).toHaveTextContent(/Os donos da empresa foram avisados/u);
      expect(post).toHaveBeenCalledExactlyOnceWith("/api/auth/second-factor-requests", { resetToken: "link-do-email", currentPassword: "Senha#Atual2026" }, expect.anything());
      await expectNoAxeViolations(document.body);
    });

    it("sem a senha, o pedido espera quem confere", async () => {
      post.mockResolvedValueOnce({ data: { accepted: true, waitUntil: null } });
      await ask();
      expect(await screen.findByRole("status")).toHaveTextContent(/dono da empresa ou a administração do DZ23 vai conferir/u);
      expect(post).toHaveBeenCalledExactlyOnceWith("/api/auth/second-factor-requests", { resetToken: "link-do-email" }, expect.anything());
    });

    it("senha errada não registra pedido", async () => {
      post.mockRejectedValueOnce(refused("AUTH_PASSWORD_CURRENT_INVALID", 400));
      await ask("errada");
      expect(await screen.findByRole("alert")).toHaveTextContent(/senha atual não confere/u);
      expect(screen.queryByRole("status")).toBeNull();
    });
  });
});
