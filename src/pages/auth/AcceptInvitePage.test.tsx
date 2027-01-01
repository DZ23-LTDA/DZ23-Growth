import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const navigate = vi.fn();
const previewInvitation = vi.fn();
const acceptInvitation = vi.fn();
const openWithFreshSession = vi.hoisted(() => vi.fn());

vi.mock("./loginRedirect", async (importOriginal) => ({ ...(await importOriginal<object>()), openWithFreshSession }));

vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return { ...actual, useNavigate: () => navigate };
});

vi.mock("@/services/team.service", () => ({
  TeamApiClient: {
    previewInvitation: (...args: unknown[]) => previewInvitation(...args),
    acceptInvitation: (...args: unknown[]) => acceptInvitation(...args),
  },
}));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { AcceptInvitePage } from "./AcceptInvitePage";
import { ApiError } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { User } from "@/types/auth";
import { toast } from "sonner";

describe("AcceptInvitePage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    previewInvitation.mockResolvedValue({
      user: { name: "Pessoa Convidada", email: "pessoa@example.com" },
    });
    acceptInvitation.mockResolvedValue({});
    useAuthStore.setState({ accessToken: null, expiresAt: null, user: null });
  });

  function renderPage() {
    render(
      <MemoryRouter initialEntries={["/auth/accept-invite?token=valid-token"]}>
        <AcceptInvitePage />
      </MemoryRouter>,
    );
  }

  function openSession(email: string) {
    useAuthStore.setState({
      accessToken: "token-de-teste",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      user: { id: "u1", name: "Pessoa", email } as User,
    });
  }

  it("quem já tem conta encontra o caminho para entrar e voltar ao convite", async () => {
    renderPage();
    expect(await screen.findByRole("link", { name: "Entrar para aceitar" })).toHaveAttribute(
      "href",
      `/auth/login?from=${encodeURIComponent("/auth/accept-invite?token=valid-token")}`,
    );
  });

  it("com a própria sessão aceita sem pedir senha", async () => {
    openSession("Pessoa@example.com");
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Aceitar convite" }));
    await waitFor(() => expect(openWithFreshSession).toHaveBeenCalledWith("/select-company"));
    expect(acceptInvitation).toHaveBeenCalledWith({ token: "valid-token" });
    expect(screen.queryByLabelText("Confirme a senha")).not.toBeInTheDocument();
  });

  it("com a sessão de outra pessoa não oferece aceitar", async () => {
    openSession("outra@example.com");
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("outra conta aberta (outra@example.com)");
    expect(screen.queryByRole("button", { name: "Aceitar convite" })).not.toBeInTheDocument();
  });

  it("depois de entrar pelo convite, o link já usado leva ao sistema", async () => {
    openSession("pessoa@example.com");
    previewInvitation.mockRejectedValue(new ApiError({ code: "not_found", message: "Not found", httpStatus: 404, details: { serverCode: "TEAM_INVITATION_INVALID" } }));
    renderPage();
    expect(await screen.findByRole("link", { name: "Ir para o sistema" })).toHaveAttribute("href", "/dashboard");
  });

  it("requires password confirmation before accepting the invitation", async () => {
    render(
      <MemoryRouter initialEntries={["/auth/accept-invite?token=valid-token"]}>
        <AcceptInvitePage />
      </MemoryRouter>,
    );

    await screen.findByText("pessoa@example.com");
    fireEvent.change(screen.getByLabelText("Senha (mínimo 12 caracteres)"), {
      target: { value: "senha-segura-123" },
    });
    fireEvent.change(screen.getByLabelText("Confirme a senha"), {
      target: { value: "senha-diferente-123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Criar conta" }));

    await waitFor(() => expect(acceptInvitation).not.toHaveBeenCalled());
  });

  it("submits only matching passwords and routes to login", async () => {
    render(
      <MemoryRouter initialEntries={["/auth/accept-invite?token=valid-token"]}>
        <AcceptInvitePage />
      </MemoryRouter>,
    );

    await screen.findByText("pessoa@example.com");
    fireEvent.change(screen.getByLabelText("Senha (mínimo 12 caracteres)"), {
      target: { value: "senha-segura-123" },
    });
    fireEvent.change(screen.getByLabelText("Confirme a senha"), {
      target: { value: "senha-segura-123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Criar conta" }));

    await waitFor(() => expect(acceptInvitation).toHaveBeenCalledWith({
      token: "valid-token",
      name: "Pessoa Convidada",
      password: "senha-segura-123",
    }));
    expect(navigate).toHaveBeenCalledWith("/auth/login?email=pessoa%40example.com", {
      state: { newAccount: { email: "pessoa@example.com", needsEmailProof: true } },
    });
  });

  async function submitWithError(error: unknown) {
    acceptInvitation.mockRejectedValueOnce(error);
    render(
      <MemoryRouter initialEntries={["/auth/accept-invite?token=valid-token"]}>
        <AcceptInvitePage />
      </MemoryRouter>,
    );
    await screen.findByText("pessoa@example.com");
    fireEvent.change(screen.getByLabelText("Senha (mínimo 12 caracteres)"), { target: { value: "senha-segura-123" } });
    fireEvent.change(screen.getByLabelText("Confirme a senha"), { target: { value: "senha-segura-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Criar conta" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    return vi.mocked(toast.error).mock.calls[0]![0];
  }

  // F0-D8f item 4: acesso revogado à empresa (403) tem mensagem própria, como os outros códigos.
  it("explains a revoked company access (TEAM_INVITATION_COMPANY_ACCESS_REVOKED, 403)", async () => {
    const error = new ApiError({ code: "forbidden", message: "Forbidden", httpStatus: 403, details: { serverCode: "TEAM_INVITATION_COMPANY_ACCESS_REVOKED" } });
    expect(await submitWithError(error)).toBe("Seu acesso a esta empresa foi revogado. Peça um novo convite ao responsável.");
    expect(navigate).not.toHaveBeenCalled();
  });

  // F0-B8: cada código tratado pela página tem a sua mensagem conferida (antes só o genérico).
  it.each([
    {
      caso: "convite inválido/expirado (TEAM_INVITATION_INVALID)",
      error: new ApiError({ code: "not_found", message: "Not found", httpStatus: 404, details: { serverCode: "TEAM_INVITATION_INVALID" } }),
      message: "Este convite é inválido, expirou ou já foi utilizado.",
    },
    {
      caso: "senha fora da política (validation)",
      error: new ApiError({ code: "validation", message: "Invalid", httpStatus: 400, details: {} }),
      message: "A senha não atende à política de segurança.",
    },
    {
      caso: "conta já ativada (conflict)",
      error: new ApiError({ code: "conflict", message: "Conflict", httpStatus: 409, details: {} }),
      message: "Esta conta já foi ativada. Entre com seu e-mail e senha.",
    },
    {
      caso: "qualquer outro código cai na mensagem genérica",
      error: new ApiError({ code: "forbidden", message: "Forbidden", httpStatus: 403, details: { serverCode: "OUTRO_CODIGO" } }),
      message: "Não foi possível aceitar este convite. Tente novamente.",
    },
    {
      caso: "erro que não é da API cai na mensagem genérica",
      error: new Error("rede caiu"),
      message: "Não foi possível aceitar este convite. Tente novamente.",
    },
  ])("mostra a mensagem certa: $caso", async ({ error, message }) => {
    expect(await submitWithError(error)).toBe(message);
    expect(navigate).not.toHaveBeenCalled();
  });
});
