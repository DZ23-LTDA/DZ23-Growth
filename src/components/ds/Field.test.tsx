import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { expectNoAxeViolations } from "@/test/axe";

describe("Field (F1-I2)", () => {
  it("liga o rótulo ao campo de texto sem o formulário precisar inventar id", async () => {
    const { container } = render(
      <Field label="Nome do cliente">
        <Input />
      </Field>,
    );
    expect(screen.getByLabelText("Nome do cliente")).toBeInstanceOf(HTMLInputElement);
    await expectNoAxeViolations(container);
  });

  it("liga o rótulo à área de texto", () => {
    render(
      <Field label="Observações">
        <Textarea />
      </Field>,
    );
    expect(screen.getByLabelText("Observações")).toBeInstanceOf(HTMLTextAreaElement);
  });

  it("dá nome à caixa de seleção pelo rótulo", async () => {
    const { container } = render(
      <Field label="Status">
        <Select value="ativo" onValueChange={() => undefined}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ativo">Ativo</SelectItem>
          </SelectContent>
        </Select>
      </Field>,
    );
    expect(screen.getByRole("combobox", { name: "Status" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("usa o id pedido pelo formulário (para ligar mensagens de erro, por exemplo)", () => {
    render(
      <Field label="E-mail" id="email-proprio">
        <Input type="email" />
      </Field>,
    );
    expect(screen.getByLabelText("E-mail")).toHaveAttribute("id", "email-proprio");
  });

  it("F1-FIX9: filho que já tem id liga o rótulo por esse id", () => {
    render(
      <Field label="Código">
        <Input id="codigo-proprio" />
      </Field>,
    );
    expect(screen.getByLabelText("Código")).toHaveAttribute("id", "codigo-proprio");
  });

  it("campo fora de um Field continua sem id", () => {
    render(<Input aria-label="Solto" />);
    expect(screen.getByLabelText("Solto")).not.toHaveAttribute("id");
  });
});
