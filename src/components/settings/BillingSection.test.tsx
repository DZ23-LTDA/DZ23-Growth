import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";

import { BillingSection } from "./BillingSection";
import { useSubscription } from "@/features/billing/useSubscription";

vi.mock("@/features/billing/useSubscription", () => ({ useSubscription: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

describe("BillingSection", () => {
  const reconcilePayment = vi.fn().mockResolvedValue({ reconciled: false, paymentStatus: "not_found" });

  beforeEach(() => {
    reconcilePayment.mockClear();
    vi.mocked(useSubscription).mockReturnValue({
      subscription: { planId: "business", billingCycle: "yearly", status: "past_due", seats: 12, companyId: "company-1" },
      plan: { name: "Business" },
      licenseState: "past_due",
      licenseError: null,
      loading: false,
      reconcilePayment,
    } as unknown as ReturnType<typeof useSubscription>);
  });

  it("renders the authoritative subscription without a fabricated billing date", () => {
    render(<MemoryRouter><BillingSection /></MemoryRouter>);

    expect(screen.getByText("Business")).toBeInTheDocument();
    expect(screen.getByText("Pagamento pendente")).toBeInTheDocument();
    expect(screen.getByText("Anual")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.queryByText("15/07/2026")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Gerenciar plano e cobrança" })).toHaveAttribute("href", "/dashboard/planos");
  });

  it("refreshes the authoritative license and confirms completion to the user", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><BillingSection /></MemoryRouter>);

    await user.click(screen.getByRole("button", { name: "Atualizar licença" }));

    expect(reconcilePayment).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Licença atualizada com os dados mais recentes.");
  });

  it("keeps the user informed when the license refresh fails", async () => {
    reconcilePayment.mockRejectedValueOnce(new Error("network unavailable"));
    const user = userEvent.setup();
    render(<MemoryRouter><BillingSection /></MemoryRouter>);

    await user.click(screen.getByRole("button", { name: "Atualizar licença" }));

    expect(toast.error).toHaveBeenCalledWith("Não foi possível atualizar a licença agora. Tente novamente.");
    expect(screen.getByRole("button", { name: "Atualizar licença" })).toBeEnabled();
  });
});
