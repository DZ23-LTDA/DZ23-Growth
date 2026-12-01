import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { PageHeader } from "@/components/ds/PageHeader";
import { expectNoAxeViolations } from "@/test/axe";

describe("PageHeader", () => {
  it("mostra um único h1 com título, descrição e ações", async () => {
    const { container } = render(
      <PageHeader
        title="Clientes"
        description="Quem compra de você."
        actions={<button type="button">Novo cliente</button>}
      />,
    );
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent("Clientes");
    expect(screen.getByText("Quem compra de você.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Novo cliente" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("sem descrição nem ações mostra só o título", () => {
    const { container } = render(<PageHeader title="Início" />);
    expect(container.querySelectorAll("p")).toHaveLength(0);
    expect(screen.getByRole("heading", { level: 1, name: "Início" })).toBeInTheDocument();
  });
});
