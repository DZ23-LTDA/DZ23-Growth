import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ stepUp: vi.fn() }));

vi.mock("@/services/auth/passkey-api-client", () => ({
  PasskeyApiClient: { stepUp: mocks.stepUp },
}));

import { AdminMasterMfaGate } from "./AdminMasterMfaGate";

describe("AdminMasterMfaGate", () => {
  beforeEach(() => mocks.stepUp.mockReset());
  afterEach(() => vi.useRealTimers());

  it("does not render administrative content until the passkey step-up succeeds", async () => {
    mocks.stepUp.mockResolvedValueOnce({ accessToken: "test", sessionId: "session", expiresAt: "2099-01-01T00:00:00.000Z" });

    render(<AdminMasterMfaGate><div>dados administrativos</div></AdminMasterMfaGate>);

    expect(screen.queryByText("dados administrativos")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Autenticar com chave de acesso" }));

    await waitFor(() => expect(mocks.stepUp).toHaveBeenCalledOnce());
    expect(await screen.findByText("dados administrativos")).toBeInTheDocument();
  });

  it("keeps the content blocked and explains a failed passkey step-up", async () => {
    mocks.stepUp.mockRejectedValueOnce(new Error("PASSKEY_FAILED"));

    render(<AdminMasterMfaGate><div>dados administrativos</div></AdminMasterMfaGate>);
    fireEvent.click(screen.getByRole("button", { name: "Autenticar com chave de acesso" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível confirmar sua chave de acesso");
    expect(screen.queryByText("dados administrativos")).not.toBeInTheDocument();
  });

  it("locks the administrative content again before the server step-up window expires", async () => {
    vi.useFakeTimers();
    mocks.stepUp.mockResolvedValueOnce({ accessToken: "test", sessionId: "session", expiresAt: "2099-01-01T00:00:00.000Z" });

    render(<AdminMasterMfaGate><div>dados administrativos</div></AdminMasterMfaGate>);
    fireEvent.click(screen.getByRole("button", { name: "Autenticar com chave de acesso" }));

    await act(async () => { await Promise.resolve(); });
    expect(mocks.stepUp).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(270_000); });

    expect(screen.queryByText("dados administrativos")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("confirmação com a chave de acesso expirou");
  });

  // F0-E1 (e2e authenticated-users na pilha local): dentro do AppShell já existe um <main>.
  it("dentro do AppShell não cria um segundo main", async () => {
    const { MainLandmarkProvider } = await import("@/components/layout/main-landmark");
    render(
      <main>
        <MainLandmarkProvider>
          <AdminMasterMfaGate><div>dados administrativos</div></AdminMasterMfaGate>
        </MainLandmarkProvider>
      </main>,
    );
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getByRole("main")).toHaveTextContent("Confirme sua identidade");
  });

  it("sozinho (host do Admin Master) mantém o main com id main-content", () => {
    render(<AdminMasterMfaGate><div>dados administrativos</div></AdminMasterMfaGate>);
    expect(screen.getByRole("main")).toHaveAttribute("id", "main-content");
  });
});
