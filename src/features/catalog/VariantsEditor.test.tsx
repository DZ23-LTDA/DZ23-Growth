import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { AttributeDraft, VariantRow } from "./catalog-form";
import { VariantsEditor } from "./VariantsEditor";

function Harness({ errors = {} }: { errors?: Record<string, string> }) {
  const [state, setState] = useState<{ attributes: AttributeDraft[]; variants: VariantRow[] }>({ attributes: [], variants: [] });
  return <VariantsEditor baseSku="cam" attributes={state.attributes} variants={state.variants} errors={errors} onChange={setState} />;
}

describe("VariantsEditor (F2-G2)", () => {
  it("grade 'P, M, G' × 'Azul, Preto' gera 6 variações com SKU e GTIN por variação", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);

    await user.click(screen.getByRole("button", { name: "Adicionar atributo" }));
    await preencher(user, screen.getByLabelText("Nome do atributo 1"), "Tamanho");
    await preencher(user, screen.getByLabelText("Valores de Tamanho"), "P, M, G");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Remover valor M de Tamanho" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Adicionar atributo" }));
    await preencher(user, screen.getByLabelText("Nome do atributo 2"), "Cor");
    await preencher(user, screen.getByLabelText("Valores de Cor"), "Azul, Preto");
    await user.tab(); // Tab também confirma (paridade com a Conta Azul)

    const grade = screen.getByRole("list", { name: "Variações" });
    expect(within(grade).getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getByText("6 variações")).toBeInTheDocument();
    expect(screen.getByLabelText("SKU de P / Azul")).toHaveValue("CAM-P-AZUL");
    expect(screen.getByLabelText("GTIN de G / Preto")).toHaveValue("");
    await expectNoAxeViolations(container);
  });

  it("remover um valor tira as combinações dele", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Adicionar atributo" }));
    await preencher(user, screen.getByLabelText("Nome do atributo 1"), "Tamanho");
    await preencher(user, screen.getByLabelText("Valores de Tamanho"), "P, M");
    await user.keyboard("{Enter}");
    expect(within(screen.getByRole("list", { name: "Variações" })).getAllByRole("listitem")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Remover valor P de Tamanho" }));
    expect(within(screen.getByRole("list", { name: "Variações" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("mostra o erro do servidor no SKU da variação", () => {
    render(
      <VariantsEditor
        baseSku="X"
        attributes={[{ name: "Tamanho", values: ["P"] }]}
        variants={[{ key: "k", attributes: { Tamanho: "P" }, sku: "X-P", gtin: "", price: "", active: true }]}
        errors={{ "variants.0.sku": "Este código (SKU) já está em uso" }}
        onChange={() => {}}
      />,
    );
    expect(screen.getByLabelText("SKU de P")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Este código (SKU) já está em uso")).toBeInTheDocument();
  });
});
