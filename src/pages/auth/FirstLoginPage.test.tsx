import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { FirstLoginPage } from "./FirstLoginPage";

describe("FirstLoginPage", () => {
  it("uses neutral first-access copy for free Starter and paid self-service flows", () => {
    render(
      <MemoryRouter initialEntries={["/onboarding/first-login?token=setup-token-1234567890"]}>
        <FirstLoginPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("Sua empresa foi ativada. Crie a senha de quem administra para acessar o DZ23.")).toBeInTheDocument();
    expect(screen.queryByText(/pagamento foi confirmado/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Criar senha e continuar" })).toBeInTheDocument();
  });
});
