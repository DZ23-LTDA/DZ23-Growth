import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AuthApiClient, type SecurityEvent } from "@/services/auth/auth-api-client";

import { SecurityActivitySection } from "./SecurityActivitySection";

const events: SecurityEvent[] = [
  {
    id: "event-1",
    action: "passkey_authenticated",
    status: "success",
    createdAt: "2026-07-28T10:00:00.000Z",
    deviceHint: "abcdef12...",
  },
  {
    id: "event-2",
    action: "passkey_authentication_failed",
    status: "denied",
    createdAt: "2026-07-28T09:00:00.000Z",
  },
];

describe("SecurityActivitySection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("shows understandable security activity without raw identifiers", async () => {
    vi.spyOn(AuthApiClient, "listSecurityEvents").mockResolvedValue(events);

    render(<SecurityActivitySection />);

    expect(await screen.findByText("Entrada com chave de acesso")).toBeInTheDocument();
    expect(screen.getByText("Tentativa com chave de acesso falhou")).toBeInTheDocument();
    expect(screen.getByText("Confirmado")).toBeInTheDocument();
    expect(screen.getByText("Atenção")).toBeInTheDocument();
    expect(screen.queryByText(/abcdef123456/u)).not.toBeInTheDocument();
  });

  it("allows the user to refresh the activity", async () => {
    const user = userEvent.setup();
    const list = vi.spyOn(AuthApiClient, "listSecurityEvents").mockResolvedValue([]);

    render(<SecurityActivitySection />);
    expect(await screen.findByText("Nenhuma atividade recente")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Atualizar" }));

    expect(list).toHaveBeenCalledTimes(2);
  });
});
