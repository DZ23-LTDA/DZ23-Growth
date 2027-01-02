import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

const repo = vi.hoisted(() => ({ listSecondFactorRequests: vi.fn(), resolveSecondFactorRequest: vi.fn() }));
vi.mock("@/features/platform-admin/PlatformAdminRepository", () => ({ getPlatformAdminRepository: () => repo }));
vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { SecondFactorRequests } from "./SecondFactorRequests";

const request = { id: "pedido-1", userId: "u1", name: "Ana", email: "ana@example.com", phone: "11 4000-0000", companies: ["Padaria da Ana"], emailVerified: false, origin: "login", createdAt: "2026-12-25T12:00:00.000Z" };
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SecondFactorRequests /></QueryClientProvider>);

describe("pedidos sobre a verificação em duas etapas", () => {
  beforeEach(() => {
    repo.listSecondFactorRequests.mockReset().mockResolvedValue([request]);
    repo.resolveSecondFactorRequest.mockReset().mockResolvedValue({ resolved: true });
  });

  it("mostra a empresa e o contato, e só desliga com o motivo e a conferência", async () => {
    const actor = userEvent.setup();
    const { container } = show();
    expect(await screen.findByText("Ana")).toBeInTheDocument();
    expect(screen.getByText("Empresa: Padaria da Ana")).toBeInTheDocument();
    expect(screen.getByText(/ana@example\.com · 11 4000-0000/u)).toBeInTheDocument();
    expect(screen.getByText(/E-mail não comprovado/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await actor.click(screen.getByRole("button", { name: "Desligar verificação" }));
    const dialog = within(await screen.findByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Desligar verificação" });
    expect(dialog.getByText(/perde também a senha/u)).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    expect(confirm).toBeDisabled();
    await actor.type(dialog.getByLabelText("Motivo"), "Falei com a Ana pelo telefone");
    expect(confirm).toBeDisabled();
    await actor.click(dialog.getByRole("radio", { name: /Liguei para um telefone/u }));
    await actor.click(confirm);

    await waitFor(() => expect(repo.resolveSecondFactorRequest).toHaveBeenCalledWith("pedido-1", {
      decision: "release", reason: "Falei com a Ana pelo telefone", identityCheck: "phone_call",
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("mostra que alguém impediu a conclusão e destaca o pedido antigo; no pedido comum e recente, nenhum dos dois", async () => {
    const recent = new Date(Date.now() - 86_400_000).toISOString();
    repo.listSecondFactorRequests.mockResolvedValue([
      { ...request, createdAt: new Date(Date.now() - 31 * 86_400_000).toISOString(), contestedAt: "2026-12-26T15:00:00.000Z" },
      { ...request, id: "pedido-2", name: "Bia", createdAt: recent },
    ]);
    show();
    const [old, fresh] = await screen.findAllByRole("listitem");
    expect(old).toHaveTextContent(/impediu que concluísse sozinho em 26\/12\/2026/u);
    expect(old).toHaveTextContent(/Pedido antigo: confirme se a pessoa ainda precisa/u);
    expect(fresh).not.toHaveTextContent(/impediu|Pedido antigo/u);
  });

  it("recusar sem conferir diz que um pedido novo ainda pode concluir sozinho em 72 horas e como impedir", async () => {
    const actor = userEvent.setup();
    show();
    await actor.click(await screen.findByRole("button", { name: "Recusar" }));
    const option = within(await screen.findByRole("dialog")).getByRole("radio", { name: /Não consegui conferir/u });
    expect(option).toHaveAccessibleDescription(/pedir de novo.*concluir sozinho depois de 72 horas.*Se desconfia, escolha a opção de baixo/u);
  });

  it("antes de desligar, lembra de confirmar que só a pessoa abre o e-mail", async () => {
    const actor = userEvent.setup();
    show();
    await actor.click(await screen.findByRole("button", { name: "Desligar verificação" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(/confirme, por telefone ou pessoalmente, que só ela abre .*@.*quem abre esse e-mail cria a senha nova/iu);
  });

  it("recusar também pede o motivo; a lista é lida de novo e, sem pedido, nada aparece", async () => {
    const actor = userEvent.setup();
    const { container } = show();
    await actor.click(await screen.findByRole("button", { name: "Recusar" }));
    const dialog = within(await screen.findByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Recusar pedido" });
    await actor.click(dialog.getByRole("radio", { name: /não é a pessoa da conta/u }));
    await actor.type(dialog.getByLabelText("Motivo"), "curto");
    expect(confirm).toBeDisabled();
    await actor.type(dialog.getByLabelText("Motivo"), " mas agora completo");
    repo.listSecondFactorRequests.mockResolvedValue([]);
    await actor.click(confirm);
    await waitFor(() => expect(repo.resolveSecondFactorRequest).toHaveBeenCalledWith("pedido-1", {
      decision: "refuse", reason: "curto mas agora completo", refusal: "not_recognized",
    }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("diz como a pessoa pediu, quando as empresas não puderam ser lidas e quando há mais pedidos", async () => {
    repo.listSecondFactorRequests.mockResolvedValue(Array.from({ length: 50 }, (_, index) => ({
      ...request, id: `pedido-${index}`, companies: index === 0 ? null : [], origin: (["google", "password_reset", "login"] as const)[index % 3],
    })));
    show();
    expect(await screen.findByText("Empresa: não foi possível consultar agora")).toBeInTheDocument();
    expect(screen.getAllByText(/pediu com a conta Google/u)).toHaveLength(17);
    expect(screen.getAllByText(/pediu pelo link do e-mail/u)).toHaveLength(17);
    expect(screen.getAllByText(/pediu só com a senha/u)).toHaveLength(16);
    expect(screen.getByText(/50 pedidos mais antigos/u)).toBeInTheDocument();
  });

  it("diz por que o servidor não aceitou a decisão", async () => {
    repo.resolveSecondFactorRequest.mockRejectedValue(new ApiError({
      code: "forbidden", message: "x", httpStatus: 403, details: { serverCode: "AUTH_SECOND_FACTOR_REQUEST_OWN" },
    }));
    const actor = userEvent.setup();
    show();
    await actor.click(await screen.findByRole("button", { name: "Recusar" }));
    const dialog = within(await screen.findByRole("dialog"));
    await actor.type(dialog.getByLabelText("Motivo"), "Pedido da minha própria conta");
    expect(dialog.getByRole("button", { name: "Recusar pedido" })).toBeDisabled();
    await actor.click(dialog.getByRole("radio", { name: /Não consegui conferir/u }));
    await actor.click(dialog.getByRole("button", { name: "Recusar pedido" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Outra pessoa da administração")));
  });
});