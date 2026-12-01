import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mutate } = vi.hoisted(() => ({ mutate: vi.fn() }));

vi.mock("@/services/hooks/useCnpjLookup", () => ({
  useCnpjLookup: () => ({ mutate, isPending: false }),
}));

import { CnpjLookupField } from "./CnpjLookupField";

describe("CnpjLookupField (F1-A3: CNPJ alfanumérico)", () => {
  beforeEach(() => mutate.mockReset());

  it("aceita CNPJ alfanumérico válido e consulta com o valor normalizado", () => {
    const onChange = vi.fn();
    render(<CnpjLookupField id="cnpj" onChange={onChange} />);
    const input = screen.getByRole("textbox");
    const button = screen.getByRole("button", { name: "Buscar dados pelo CNPJ" });

    fireEvent.change(input, { target: { value: "12abc34501de35" } });
    expect(button).toBeEnabled();
    fireEvent.click(button);

    expect(mutate).toHaveBeenCalledWith("12ABC34501DE35");
  });

  it("formata com a máscara ao sair do campo quando o CNPJ é válido", () => {
    const onChange = vi.fn();
    render(<CnpjLookupField id="cnpj" onChange={onChange} />);
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "12abc34501de35" } });
    fireEvent.blur(input);

    expect(input).toHaveValue("12.ABC.345/01DE-35");
    expect(onChange).toHaveBeenLastCalledWith("12.ABC.345/01DE-35");
  });

  it("não habilita a consulta nem formata um CNPJ inválido", () => {
    render(<CnpjLookupField id="cnpj" />);
    const input = screen.getByRole("textbox");
    const button = screen.getByRole("button", { name: "Buscar dados pelo CNPJ" });

    fireEvent.change(input, { target: { value: "11222333000182" } });
    fireEvent.blur(input);

    expect(button).toBeDisabled();
    expect(input).toHaveValue("11222333000182");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("Enter no campo dispara a consulta de um CNPJ válido", () => {
    render(<CnpjLookupField id="cnpj" />);
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "11.222.333/0001-81" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mutate).toHaveBeenCalledWith("11222333000181");
  });
});
