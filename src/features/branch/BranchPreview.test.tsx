import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { BranchPreview } from "@/features/branch/BranchPreview";
import { expectNoAxeViolations } from "@/test/axe";

describe("BranchPreview (prévia do que muda ao escolher o ramo)", () => {
  it("de comércio para serviços: o menu passa a começar por Agenda e nada é desligado", async () => {
    const { container } = render(<BranchPreview current="comercio" next="servicos" />);

    expect(screen.getByText("O menu passa a começar por Agenda")).toBeInTheDocument();
    expect(screen.getByText("Nada é desligado — o que não é do seu ramo fica em “Mais” e você pode fixar no menu.")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("mostra os destaques do novo ramo pelo nome do menu", () => {
    render(<BranchPreview current="comercio" next="servicos" />);

    const destaques = screen.getByRole("list", { name: "Em destaque para o seu ramo" });
    expect(destaques).toHaveTextContent("Agenda");
    expect(destaques).toHaveTextContent("Cobranças");
    // F5-J1: Ordens de serviço entra nos destaques de serviços (no lugar de Notas fiscais, da F4; o limite é de quatro).
    expect(destaques).toHaveTextContent("Ordens de serviço");
    expect(destaques).not.toHaveTextContent("Notas fiscais");
  });

  it("mostra o nome que os itens passam a ter", () => {
    render(<BranchPreview current="comercio" next="servicos" />);
    expect(screen.getByText(/Seus itens passam a se chamar/)).toHaveTextContent("Serviço");
  });

  it("mesmo ramo: o menu continua começando pelo mesmo item", () => {
    render(<BranchPreview current="comercio" next="comercio" />);
    expect(screen.getByText("O menu continua começando por Caixa")).toBeInTheDocument();
    expect(screen.getByText("Nada é desligado — o que não é do seu ramo fica em “Mais” e você pode fixar no menu.")).toBeInTheDocument();
  });

  it("sem ramo atual (primeiro cadastro), descreve o ramo escolhido", () => {
    render(<BranchPreview current={null} next="industria" />);
    expect(screen.getByText("O menu passa a começar por Produtos")).toBeInTheDocument();
  });
});
