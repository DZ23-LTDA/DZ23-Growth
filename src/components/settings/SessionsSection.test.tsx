import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import type { DeviceSession } from "@/services/auth/auth-api-client";

import { SessionsSection } from "./SessionsSection";

const listSessions = vi.fn<() => Promise<DeviceSession[]>>();
const revokeSession = vi.fn<(id: string) => Promise<void>>();
const revokeOtherSessions = vi.fn<() => Promise<number>>();
const auth = { listSessions, revokeSession, revokeOtherSessions };

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => auth,
}));

function session(index: number, current = false): DeviceSession {
  return {
    sessionId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    current,
    deviceLabel: current ? "Este notebook" : `Dispositivo ${index}`,
    createdAt: new Date(Date.UTC(2026, 6, 1, index)).toISOString(),
    lastUsedAt: new Date(Date.UTC(2026, 6, 1, index)).toISOString(),
    ipHint: "IP protegido",
  };
}

describe("SessionsSection", () => {
  beforeEach(() => {
    listSessions.mockReset();
    revokeSession.mockReset();
    revokeOtherSessions.mockReset();
  });

  it("encerra todas as outras sessões em uma única operação no servidor", async () => {
    const user = userEvent.setup();
    listSessions.mockResolvedValue([session(1, true), session(2), session(3)]);
    revokeOtherSessions.mockResolvedValue(2);

    render(<SessionsSection />);
    expect(await screen.findByText("3 sessões ativas")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Encerrar outras sessões" }));
    await user.click(screen.getByRole("button", { name: "Encerrar demais" }));

    await waitFor(() => {
      expect(revokeOtherSessions).toHaveBeenCalledTimes(1);
      expect(revokeSession).not.toHaveBeenCalled();
      expect(screen.getByText("1 sessão ativa")).toBeInTheDocument();
    });
  });

  it("confirmação cancelada: as outras sessões continuam na lista e a tela diz o que fazer", async () => {
    const user = userEvent.setup();
    listSessions.mockResolvedValue([session(1, true), session(2)]);
    revokeOtherSessions.mockRejectedValue(new ApiError({ code: "forbidden", message: "x", httpStatus: 403, details: { serverCode: "AUTH_REAUTH_REQUIRED" } }));
    const error = vi.spyOn(toast, "error");
    render(<SessionsSection />);
    expect(await screen.findByText("2 sessões ativas")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Encerrar outras sessões" }));
    await user.click(screen.getByRole("button", { name: "Encerrar demais" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("entre de novo com o Google")));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByText("2 sessões ativas")).toBeInTheDocument();
  });

  it("prioriza a sessão atual e limita a lista extensa até o usuário pedir", async () => {
    const user = userEvent.setup();
    listSessions.mockResolvedValue([session(1, true), ...Array.from({ length: 11 }, (_, index) => session(index + 2))]);

    render(<SessionsSection />);

    expect(await screen.findByText("12 sessões ativas")).toBeInTheDocument();
    expect(screen.getByText("Este notebook")).toBeInTheDocument();
    expect(screen.queryByText("Dispositivo 2")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mostrar todas (4 ocultas)" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Mostrar todas (4 ocultas)" }));
    expect(screen.getByText("Dispositivo 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mostrar menos" })).toBeInTheDocument();
  });

  it("remove apenas a sessão escolhida depois da resposta da API", async () => {
    const user = userEvent.setup();
    listSessions.mockResolvedValue([session(1, true), session(2)]);
    revokeSession.mockResolvedValue();

    render(<SessionsSection />);
    expect(await screen.findByText("Dispositivo 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Encerrar" }));

    await waitFor(() => {
      expect(revokeSession).toHaveBeenCalledWith(session(2).sessionId);
      expect(screen.queryByText("Dispositivo 2")).not.toBeInTheDocument();
    });
  });
});
