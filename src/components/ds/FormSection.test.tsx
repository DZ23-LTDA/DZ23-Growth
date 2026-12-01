import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FormSection } from "@/components/ds/FormSection";
import { expectNoAxeViolations } from "@/test/axe";

describe("FormSection", () => {
  it("agrupa os campos numa região nomeada pelo título", async () => {
    const { container } = render(
      <FormSection title="Dados de contato" description="Para enviar cobranças.">
        <label htmlFor="email">E-mail</label>
        <input id="email" type="email" />
      </FormSection>,
    );
    const regiao = screen.getByRole("region", { name: "Dados de contato" });
    expect(regiao).toContainElement(screen.getByLabelText("E-mail"));
    expect(screen.getByRole("heading", { level: 2, name: "Dados de contato" })).toBeInTheDocument();
    expect(screen.getByText("Para enviar cobranças.")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
