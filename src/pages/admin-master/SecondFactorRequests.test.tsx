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

  it("recusar também pede o motivo; a lista é lida de novo e, sem pedido, nada aparece", async () => {
    const actor = userEvent.setup();
    const { container } = show();
    await actor.click(await screen.findByRole("button", { name: "Recusar" }));
    const dialog = within(await screen.findByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Recusar pedido" });
    expect(dialog.queryByRole("radio")).not.toBeInTheDocument();
    await actor.type(dialog.getByLabelText("Motivo"), "curto");
    expect(confirm).toBeDisabled();
    await actor.type(dialog.getByLabelText("Motivo"), " mas agora completo");
    repo.listSecondFactorRequests.mockResolvedValue([]);
    await actor.click(confirm);
    await waitFor(() => expect(repo.resolveSecondFactorRequest).toHaveBeenCalledWith("pedido-1", { decision: "refuse", reason: "curto mas agora completo" }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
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
    await actor.click(dialog.getByRole("button", { name: "Recusar pedido" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Outra pessoa da administração")));
  });
});