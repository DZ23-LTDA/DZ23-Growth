import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";

import { PasskeysSection } from "./PasskeysSection";

vi.mock("@/services/auth/passkey-api-client", () => ({
  PasskeyApiClient: {
    list: vi.fn(),
    register: vi.fn(),
    remove: vi.fn(),
  },
}));

describe("PasskeysSection", () => {
  beforeEach(() => {
    vi.mocked(PasskeyApiClient.list).mockResolvedValue([]);
    vi.mocked(PasskeyApiClient.register).mockReset();
    vi.mocked(PasskeyApiClient.remove).mockReset();
  });

  it("cadastra uma passkey usando o contrato real", async () => {
    const user = userEvent.setup();
    const created = {
      id: "c6a52e58-17e6-47db-b26c-81077eadcb86",
      name: "Notebook do escritório",
      createdAt: "2026-07-27T12:00:00.000Z",
      lastUsedAt: undefined,
      backedUp: true,
      deviceType: "multiDevice",
    };
    vi.mocked(PasskeyApiClient.register).mockResolvedValue(created);

    render(<PasskeysSection />);
    await user.type(screen.getByLabelText(/nome deste dispositivo/i), created.name);
    await user.click(screen.getByRole("button", { name: /adicionar passkey/i }));

    await waitFor(() => expect(PasskeyApiClient.register).toHaveBeenCalledWith(created.name));
    expect(await screen.findByText(created.name)).toBeInTheDocument();
    expect(screen.getByText("Sincronizada")).toBeInTheDocument();
  });

  it("sem o e-mail confirmado, diz por que ainda não pode cadastrar e o que fazer", async () => {
    vi.mocked(PasskeyApiClient.register).mockRejectedValue(new ApiError({
      code: "forbidden", message: "x", httpStatus: 403, details: { serverCode: "AUTH_EMAIL_PROOF_REQUIRED" },
    }));
    const user = userEvent.setup();
    render(<PasskeysSection />);
    await user.click(await screen.findByRole("button", { name: /adicionar passkey/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Esqueci minha senha.*Google/u);
  });

  it("lista passkeys existentes", async () => {
    vi.mocked(PasskeyApiClient.list).mockResolvedValue([{ id: "9ce6d783-f229-4b4a-b649-d07975a27421", name: "Celular", createdAt: "2026-07-27T12:00:00.000Z", lastUsedAt: undefined, backedUp: false, deviceType: "singleDevice" }]);
    render(<PasskeysSection />);
    expect(await screen.findByText("Celular")).toBeInTheDocument();
    expect(screen.getByText("Neste dispositivo")).toBeInTheDocument();
  });
});
