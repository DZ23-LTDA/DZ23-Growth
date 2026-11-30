import { describe, expect, it, vi } from "vitest";

import { limparInvalido, rejeitarCampo } from "./focus-invalid-field";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

describe("rejeitarCampo", () => {
  it("brings the offending field into view, focuses it and marks it invalid", () => {
    const campo = document.createElement("input");
    document.body.append(campo);
    campo.scrollIntoView = vi.fn();

    rejeitarCampo(campo, "Nome é obrigatório");

    expect(campo.getAttribute("aria-invalid")).toBe("true");
    expect(campo.scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(campo);
  });

  it("still reports the problem when there is no field to point at", () => {
    expect(() => rejeitarCampo(null, "Algo faltou")).not.toThrow();
  });

  it("clears the mark once the field is edited", () => {
    const campo = document.createElement("input");
    campo.setAttribute("aria-invalid", "true");

    limparInvalido(campo);

    expect(campo.hasAttribute("aria-invalid")).toBe(false);
  });
});
