import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

/** Redefinição de senha de conta com segundo fator: pede o código, mostra as chaves suspensas e oferece a saída. */
const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<object>()), api: { post, get: vi.fn() } }));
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

    expect(await screen.findByText(/Pedido registrado/u)).toBeInTheDocument();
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
});
