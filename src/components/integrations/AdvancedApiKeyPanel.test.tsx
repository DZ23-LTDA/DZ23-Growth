import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { AdvancedApiKeyPanel } from "./AdvancedApiKeyPanel";
import type { IntegrationProvider } from "@/types/integrations";

const provider: IntegrationProvider = {
  id: "stripe",
  name: "Stripe",
  vendor: "Stripe",
  category: "payments",
  authKinds: ["api_key"],
  primaryAuth: "api_key",
  shortDescription: "Pagamentos.",
  permissions: [],
  advancedApiKey: { label: "Secret Key", placeholder: "sk_••••" },
  logoInitials: "St",
};

describe("AdvancedApiKeyPanel", () => {
  it("uses provider-specific secure fields without showing a real secret example", async () => {
    const user = userEvent.setup();

    render(<AdvancedApiKeyPanel provider={provider} onSubmit={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /modo avançado/i }));

    const field = screen.getByLabelText("Secret Key");

    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("placeholder", "sk_••••");
    expect(field).toHaveAttribute("autocomplete", "off");
    expect(screen.queryByPlaceholderText(/sk_live_/i)).not.toBeInTheDocument();
  });
});
