import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations } from "@/test/axe";

const repo = vi.hoisted(() => ({ listSecondFactorRequests: vi.fn(), resolveSecondFactorRequest: vi.fn() }));
vi.mock("@/features/platform-admin/PlatformAdminRepository", () => ({ getPlatformAdminRepository: () => repo }));
vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SecondFactorRequests } from "./SecondFactorRequests";

const request = { id: "pedido-1", userId: "u1", name: "Ana", email: "ana@example.com", emailVerified: false, origin: "login", createdAt: "2026-12-25T12:00:00.000Z" };
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SecondFactorRequests /></QueryClientProvider>);

describe("pedidos sobre a verificação em duas etapas", () => {
  beforeEach(() => {
    repo.listSecondFactorRequests.mockReset().mockResolvedValue([request]);
    repo.resolveSecondFactorRequest.mockReset().mockResolvedValue({ resolved: true });
  });

  it("mostra quem pediu e só desliga depois da confirmação", async () => {
    const actor = userEvent.setup();
    const { container } = show();
    expect(await screen.findByText("Ana")).toBeInTheDocument();
    expect(screen.getByText(/E-mail não comprovado/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await actor.click(screen.getByRole("button", { name: "Desligar verificação" }));
    expect(repo.resolveSecondFactorRequest).not.toHaveBeenCalled();
    await actor.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Desligar verificação" }));
    await waitFor(() => expect(repo.resolveSecondFactorRequest).toHaveBeenCalledWith("pedido-1", "release"));
  });

  it("recusar resolve o pedido e a lista é lida de novo; sem pedido, nada aparece", async () => {
    const actor = userEvent.setup();
    const { container } = show();
    const refuse = await screen.findByRole("button", { name: "Recusar" });
    repo.listSecondFactorRequests.mockResolvedValue([]);
    await actor.click(refuse);
    await waitFor(() => expect(repo.resolveSecondFactorRequest).toHaveBeenCalledWith("pedido-1", "refuse"));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
