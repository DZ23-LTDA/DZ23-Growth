import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChangePasswordDialog } from "./ChangePasswordDialog";

const { ownApiKeys, changePassword } = vi.hoisted(() => ({ ownApiKeys: vi.fn(), changePassword: vi.fn() }));
vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, USE_REST_API: true, runtime: { ...original.runtime, USE_REST_API: true } };
});
vi.mock("@/services/auth/auth-api-client", () => ({ AuthApiClient: { ownApiKeys, changePassword } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const keys = [{ id: "k1", name: "Loja virtual", maskedToken: "dz23_live_ab" }, { id: "k2", name: "Catraca", maskedToken: "dz23_live_cd" }];

async function fill() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Senha atual"), "Primeira#Senha2026");
  await user.type(screen.getByLabelText("Nova senha"), "Segunda#Senha2026");
  await user.type(screen.getByLabelText("Confirmar nova senha"), "Segunda#Senha2026");
  return user;
}

describe("SEG-13: troca da própria senha e as chaves de API da pessoa", () => {
  beforeEach(() => { changePassword.mockResolvedValue({ revokedOtherSessions: 0, suspendedApiKeys: [] }); });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("mostra as chaves que ela criou já marcadas para desligar; só a desmarcada continua", async () => {
    ownApiKeys.mockResolvedValue(keys);
    render(<ChangePasswordDialog open onOpenChange={vi.fn()} />);
    const [shop, gate] = [await screen.findByRole("checkbox", { name: /Desligar Loja virtual/u }), screen.getByRole("checkbox", { name: /Desligar Catraca/u })];
    expect(shop).toBeChecked();
    expect(gate).toBeChecked();
    const user = await fill();
    await user.click(gate);
    await user.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith({ currentPassword: "Primeira#Senha2026", newPassword: "Segunda#Senha2026", keepApiKeyIds: ["k2"] }));
  });

  it("sem chave não pergunta nada; sem conseguir ver, avisa que continuam ligadas e deixa trocar a senha", async () => {
    ownApiKeys.mockResolvedValue([]);
    const view = render(<ChangePasswordDialog open onOpenChange={vi.fn()} />);
    let user = await fill();
    expect(screen.queryByText("Chaves de API que você criou")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(changePassword).toHaveBeenLastCalledWith(expect.objectContaining({ keepApiKeyIds: [] })));
    view.unmount();

    ownApiKeys.mockRejectedValue(new Error("fora do ar"));
    render(<ChangePasswordDialog open onOpenChange={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("continuam ligadas");
    user = await fill();
    await user.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(changePassword).toHaveBeenCalledTimes(2));
    expect(changePassword.mock.lastCall![0]).not.toHaveProperty("keepApiKeyIds");
  });
});
