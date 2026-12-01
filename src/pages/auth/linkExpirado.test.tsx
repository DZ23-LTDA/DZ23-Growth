/**
 * F1-B3 (A21): links com token inválido ou expirado (convite, aceite e redefinição de senha)
 * mostram a mesma tela "Este link não vale mais" com a ação "Pedir um novo link".
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";

const previewInvitation = vi.fn();
const acceptInvitation = vi.fn();
const confirmPasswordReset = vi.fn();

vi.mock("@/services/team.service", () => ({
  TeamApiClient: {
    previewInvitation: (...args: unknown[]) => previewInvitation(...args),
    acceptInvitation: (...args: unknown[]) => acceptInvitation(...args),
  },
}));

vi.mock("@/services/auth/auth-api-client", () => ({
  AuthApiClient: {
    confirmPasswordReset: (...args: unknown[]) => confirmPasswordReset(...args),
  },
}));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { AcceptInvitePage } from "./AcceptInvitePage";
import { InvitePage } from "./InvitePage";
import { ResetPasswordPage } from "./ResetPasswordPage";

function tokenError(serverCode: string) {
  return new ApiError({ code: "validation", message: "Token", httpStatus: 400, details: { serverCode } });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/auth/invite" element={<InvitePage />} />
        <Route path="/auth/accept-invite" element={<AcceptInvitePage />} />
        <Route path="/auth/reset" element={<ResetPasswordPage />} />
        <Route path="/auth/forgot" element={<p>Tela de esqueci a senha</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function expectExpiredLink(href: string) {
  expect(await screen.findByRole("heading", { name: "Este link não vale mais" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Pedir um novo link" })).toHaveAttribute("href", href);
}

const CODES = ["TOKEN_INVALID", "TOKEN_EXPIRED"] as const;

describe("links que não valem mais (F1-B3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("AcceptInvitePage", () => {
    it.each([...CODES, "TEAM_INVITATION_INVALID"])("prévia com %s mostra Este link não vale mais", async (code) => {
      previewInvitation.mockRejectedValue(tokenError(code));
      renderAt("/auth/accept-invite?token=velho");
      await expectExpiredLink("/auth/invite");
      expect(screen.queryByLabelText("Confirme a senha")).not.toBeInTheDocument();
    });

    it("link sem token também não vale", async () => {
      renderAt("/auth/accept-invite");
      await expectExpiredLink("/auth/invite");
      expect(previewInvitation).not.toHaveBeenCalled();
    });

    it("falha de rede na prévia é erro com Tentar de novo, não link expirado", async () => {
      previewInvitation.mockRejectedValueOnce(new ApiError({ code: "network", message: "rede" }));
      previewInvitation.mockResolvedValueOnce({ user: { name: "Pessoa", email: "pessoa@example.com" } });
      renderAt("/auth/accept-invite?token=bom");
      fireEvent.click(await screen.findByRole("button", { name: "Tentar de novo" }));
      expect(await screen.findByText("pessoa@example.com")).toBeInTheDocument();
      expect(previewInvitation).toHaveBeenCalledTimes(2);
    });

    it("aceite recusado por token expirado troca o formulário pela tela de link expirado", async () => {
      previewInvitation.mockResolvedValue({ user: { name: "Pessoa", email: "pessoa@example.com" } });
      acceptInvitation.mockRejectedValue(tokenError("TOKEN_EXPIRED"));
      renderAt("/auth/accept-invite?token=quase");
      await screen.findByText("pessoa@example.com");
      fireEvent.change(screen.getByLabelText("Senha (mínimo 12 caracteres)"), { target: { value: "senha-segura-123" } });
      fireEvent.change(screen.getByLabelText("Confirme a senha"), { target: { value: "senha-segura-123" } });
      fireEvent.click(screen.getByRole("button", { name: "Criar conta" }));
      await expectExpiredLink("/auth/invite");
    });
  });

  describe("InvitePage", () => {
    it.each(CODES)("link de convite com %s mostra Este link não vale mais", async (code) => {
      previewInvitation.mockRejectedValue(tokenError(code));
      renderAt("/auth/invite?token=velho");
      await expectExpiredLink("/auth/invite");
      expect(previewInvitation).toHaveBeenCalledWith("velho");
    });

    it("link de convite válido segue para o aceite", async () => {
      previewInvitation.mockResolvedValue({ user: { name: "Pessoa", email: "pessoa@example.com" } });
      renderAt("/auth/invite?token=bom");
      expect(await screen.findByText("pessoa@example.com")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Criar conta" })).toBeInTheDocument();
    });

    it("sem token explica como pedir um novo convite", () => {
      renderAt("/auth/invite");
      expect(screen.getByText(/Peça a quem administra a empresa para enviar um novo convite/)).toBeInTheDocument();
    });
  });

  describe("ResetPasswordPage", () => {
    it.each([...CODES, "AUTH_RESET_TOKEN_INVALID"])("redefinição recusada com %s mostra Este link não vale mais", async (code) => {
      confirmPasswordReset.mockRejectedValue(tokenError(code));
      renderAt("/auth/reset?token=velho");
      fireEvent.change(screen.getByLabelText("Nova senha"), { target: { value: "senha-segura-123" } });
      fireEvent.change(screen.getByLabelText("Confirmar senha"), { target: { value: "senha-segura-123" } });
      fireEvent.click(screen.getByRole("button", { name: "Redefinir" }));
      await expectExpiredLink("/auth/forgot");
      expect(screen.queryByLabelText("Nova senha")).not.toBeInTheDocument();
    });

    it("link sem token não vale", async () => {
      renderAt("/auth/reset");
      await expectExpiredLink("/auth/forgot");
    });

    it("outro erro mantém o formulário e não diz que o link expirou", async () => {
      const { toast } = await import("sonner");
      confirmPasswordReset.mockRejectedValue(new ApiError({ code: "server", message: "x", httpStatus: 500 }));
      renderAt("/auth/reset?token=bom");
      fireEvent.change(screen.getByLabelText("Nova senha"), { target: { value: "senha-segura-123" } });
      fireEvent.change(screen.getByLabelText("Confirmar senha"), { target: { value: "senha-segura-123" } });
      fireEvent.click(screen.getByRole("button", { name: "Redefinir" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(screen.queryByText("Este link não vale mais")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Nova senha")).toBeInTheDocument();
    });
  });
});
